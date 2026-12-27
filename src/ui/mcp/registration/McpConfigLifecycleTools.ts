/**
 * MCP-инструменты жизненного цикла конфигурации/расширения и мостов CFE.
 *
 * Домен «configLifecycle»: create_configuration, create_extension, cfe_borrow,
 * cfe_patch_method, cfe_diff, execute_command.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as vscode from 'vscode';
import * as z from 'zod/v4';
import {
  CONFIGURATION_COMMAND_STATUSES,
  type ConfigurationCommandOutcome,
  isConfigurationCommandSucceeded,
} from '../../commands/ext/configurationCommandOutcome';
import {
  type ConfigurationTargetRequest,
  parseConfigurationSelectionArgs,
} from '../../commands/ext/configurationTargetSelection';
import { canonicalToLegacyModulePath, cfeModuleOwnerCanonical } from '../McpPathResolvers';
import { runDumpConfigurationToCf, runLoadConfigurationFromCf } from '../../commands/ext/CfFileCommandRunner';
import { runDumpAllExtensionsToCfe, runLoadAllExtensionsFromCfe } from '../../commands/ext/CfeBatchCommandRunner';
import { CFE_MANIFEST_FILE_NAME, type CfeBatchReport } from '../../../infra/cfFile';
import { buildCfApplyTarget } from '../../commands/ext/CfFileTarget';
import { runApplyDatabaseConfiguration } from '../../commands/ext/ExtensionCommandRunner';
import type { ConfigurationOperationGuard } from '../../../infra/process/ConfigurationOperationGuard';
import { CONFIGURATION_OPERATION_BUSY_MESSAGE } from '../../commands/ext/configurationOperationBusy';
import { workspaceWritePathHint } from './McpMutationGate';
import type { McpRegistrationDeps } from './McpRegistrationDeps';

const ALLOWED_COMMANDS = [
  'onecdev.refresh',
  'onecdev.importConfigurations',
  'onecdev.updateChangedConfigurations',
] as const;

type AllowedCommandId = (typeof ALLOWED_COMMANDS)[number];

/**
 * Исход формирует сама команда (она же держит guard), мост лишь переводит его
 * в ответ: предпроверка guard'а здесь была бы вторым источником правды и не
 * защищала бы от захвата между проверкой и вызовом.
 */
async function executeAllowedCommand(
  command: AllowedCommandId,
  request?: ConfigurationTargetRequest
): Promise<ConfigurationCommandOutcome> {
  if (command === 'onecdev.refresh') {
    // Перечитывание дерева не работает с базой и не возвращает исход; его
    // завершение без исключения и есть успех.
    await vscode.commands.executeCommand(command);
    return { status: 'done', completed: [] };
  }
  return vscode.commands.executeCommand<ConfigurationCommandOutcome>(command, request);
}

function toExecuteCommandResponse(
  command: AllowedCommandId,
  outcome: ConfigurationCommandOutcome
): Record<string, unknown> {
  const { status, ...details } = outcome;
  return { command, outcome: status, result: isConfigurationCommandSucceeded(outcome), ...details };
}

export function registerConfigLifecycleTools(server: McpServer, deps: McpRegistrationDeps): void {
  const { services, gate, paths } = deps;
  const writePathHint = workspaceWritePathHint(gate.workspaceRoots());

  server.registerTool(
    'onecdev_create_configuration',
    {
      title: 'Создать пустую конфигурацию',
      description: `Создаёт scaffold CF: Configuration.xml и Languages/Русский.xml. ${writePathHint}`,
      inputSchema: z.object({
        name: z.string(),
        synonym: z.string().optional(),
        outputDir: z.string(),
        version: z.string().optional(),
        vendor: z.string().optional(),
        compatibilityMode: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.outputDir);
      const result = target.services.configurationScaffoldService.createConfiguration({ ...args, outputDir: target.path });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_create_extension',
    {
      title: 'Создать расширение',
      description: `Создаёт scaffold CFE: Configuration.xml, язык и опциональную основную роль. ${writePathHint}`,
      inputSchema: z.object({
        name: z.string(),
        synonym: z.string().optional(),
        namePrefix: z.string().optional(),
        outputDir: z.string(),
        purpose: z.enum(['Patch', 'Customization', 'AddOn']).optional(),
        version: z.string().optional(),
        vendor: z.string().optional(),
        compatibilityMode: z.string().optional(),
        configPath: z.string().optional(),
        noRole: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    (args) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(args.outputDir);
      gate.assertOptionalPathInScope(args.configPath, target, 'configPath');
      const result = target.services.configurationScaffoldService.createExtension({ ...args, outputDir: target.path });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_dump_cf',
    {
      title: 'Выгрузить конфигурацию в CF-файл',
      description: [
        'Выгружает конфигурацию базы в бинарный файл через пакетный Конфигуратор: основную конфигурацию в .cf,',
        'расширение — в .cfe (если задан extensionName).',
        'Файл появляется на целевом пути только при успешном завершении; overwrite разрешает заменить существующий файл.',
        'Для выгрузки ВСЕХ расширений базы одной операцией используйте onecdev_dump_all_cfe — этот инструмент работает с одним объектом за вызов.',
        writePathHint,
      ].join(' '),
      inputSchema: z.object({
        outputFile: z.string(),
        extensionName: z.string().optional(),
        overwrite: z.boolean().optional(),
      }),
      annotations: {
        // Выгрузка не меняет ни базу, ни файлы проекта; единственный побочный
        // эффект — создание указанного файла, защищённого guard'ом overwrite.
        destructiveHint: false,
      },
    },
    async ({ outputFile: requestedFile, extensionName, overwrite }) => gate.wrapAsync(async () => {
      const target = gate.resolveWorkspaceWriteTarget(requestedFile);
      let failureReason = '';
      const dumped = await withConfigurationOperationLock(target.services.configurationOperationGuard, 'MCP: выгрузка конфигурации в файл', () => runDumpConfigurationToCf({
        workspaceFolder: target.services.workspaceFolder,
        outputChannel: target.services.outputChannel,
        secrets: target.services.projectSecretStorage,
        outputFile: target.path,
        extensionName,
        overwrite: overwrite ?? false,
        silent: true,
        onFailureReason: reason => { failureReason = reason; },
      }));
      if (!dumped) {
        throw new Error(`Выгрузка в файл не выполнена.${formatFailureReason(failureReason)} Подробности — в журнале «1С Редактор».`);
      }
      return { outputFile: target.path, extensionName: extensionName ?? '', overwrite: overwrite ?? false };
    })
  );

  server.registerTool(
    'onecdev_load_cf',
    {
      title: 'Загрузить конфигурацию из CF-файла',
      description: [
        'Загружает конфигурацию из бинарного файла в базу через пакетный Конфигуратор: .cf — в основную конфигурацию,',
        '.cfe — в расширение (если задан extensionName; несуществующее расширение при этом создаётся в базе).',
        'Операция необратима и требует confirm: true.',
        'Конфигурация БАЗЫ при загрузке не обновляется — примените изменения отдельно через applyToDatabase: true.',
        'XML-выгрузка проекта после загрузки перестаёт соответствовать базе: выполните импорт конфигураций.',
      ].join(' '),
      inputSchema: z.object({
        inputFile: z.string(),
        extensionName: z.string().optional(),
        confirm: z.boolean(),
        applyToDatabase: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ inputFile, extensionName, confirm, applyToDatabase }) => {
      // Проверяем значение, а не только наличие поля: агент может прислать
      // confirm=false — неявного согласия по умолчанию у необратимой
      // операции быть не должно.
      if (!confirm) {
        return gate.toolError(new Error(
          'Загрузка из файла необратимо заменяет содержимое конфигурации в базе: '
          + 'текущее содержимое будет потеряно, а при сбое часть изменений всё равно может быть применена. '
          + 'Передайте confirm: true, чтобы подтвердить операцию.'
        ));
      }
      return gate.wrapAsync(async () => withConfigurationOperationLock(services.configurationOperationGuard, 'MCP: загрузка конфигурации из файла', async () => {
        let failureReason = '';
        const loaded = await runLoadConfigurationFromCf({
          workspaceFolder: services.workspaceFolder,
          outputChannel: services.outputChannel,
          secrets: services.projectSecretStorage,
          inputFile,
          extensionName,
          silent: true,
          onFailureReason: reason => { failureReason = reason; },
        });
        if (!loaded) {
          throw new Error(
            'Загрузка из файла не выполнена. Часть изменений могла быть применена — проверьте состояние базы. '
            + `loaded: false; applied: false; stateUncertain: true.${formatFailureReason(failureReason)} `
            + 'Подробности — в журнале «1С Редактор».'
          );
        }
        let applied = false;
        let applyReason = '';
        if (applyToDatabase === true) {
          applied = await runApplyDatabaseConfiguration(
            buildCfApplyTarget(services.workspaceFolder.uri.fsPath, extensionName ?? ''),
            services.workspaceFolder,
            services.outputChannel,
            services.projectSecretStorage,
            false,
            {
              silent: true,
              hooks: {
                silent: true,
                onFailureReason: reason => { applyReason = reason; },
              },
            }
          );
          if (!applied) {
            throw new Error(
              'Конфигурация загружена из файла, но применение к базе не выполнено. '
              + `loaded: true; applied: false; stateUncertain: true.${formatFailureReason(applyReason)} `
              + 'Подробности — в журнале «1С Редактор».'
            );
          }
        }
        // Конфигурация проекта НЕ помечается изменённой: файлы проекта не
        // менялись, а пометка привела бы к тому, что «обновить изменённые
        // конфигурации» залило бы СТАРЫЕ файлы обратно в базу поверх
        // только что загруженного CF.
        return {
          inputFile,
          extensionName: extensionName ?? '',
          databaseConfigurationUpdated: applied,
          projectSourcesOutdated: true,
        };
      }));
    }
  );

  server.registerTool(
    'onecdev_dump_all_cfe',
    {
      title: 'Выгрузить все расширения базы в CFE-файлы',
      description: [
        'Выгружает КАЖДОЕ подключённое к базе расширение в отдельный .cfe-файл каталога outputDir.',
        'Список расширений берётся у самой базы; рядом с файлами пишется манифест cfe-dump.json,',
        'по которому загрузка восстанавливает исходные имена расширений (имя файла санитизируется необратимо).',
        'Отказ по отдельному расширению не останавливает операцию: такие расширения возвращаются в failed,',
        'их прежние файлы остаются нетронутыми. overwrite разрешает заменять уже существующие файлы каталога.',
        writePathHint,
      ].join(' '),
      inputSchema: z.object({
        outputDir: z.string(),
        overwrite: z.boolean().optional(),
      }),
      annotations: {
        // Выгрузка не меняет ни базу, ни файлы проекта.
        destructiveHint: false,
      },
    },
    async ({ outputDir: requestedDir, overwrite }) => gate.wrapAsync(async () => {
      const target = gate.resolveWorkspaceWriteTarget(requestedDir);
      return withConfigurationOperationLock(target.services.configurationOperationGuard, 'MCP: выгрузка всех расширений в CFE', async () => {
        const result = await runDumpAllExtensionsToCfe({
          workspaceFolder: target.services.workspaceFolder,
          outputChannel: target.services.outputChannel,
          secrets: target.services.projectSecretStorage,
          outputDir: target.path,
          overwrite: overwrite ?? false,
          silent: true,
        });
        const report = assertBatchReport(result.report, 'Пакетная выгрузка расширений не выполнена.', result.failureReason);
        // Частичный отказ — УСПЕХ со списком failed: выгрузка базу не меняет, а
        // готовые бэкапы ценны сами по себе и исключение их бы скрыло.
        return {
          outputDir: target.path,
          overwrite: overwrite ?? false,
          manifestFile: CFE_MANIFEST_FILE_NAME,
          dumped: report.items.filter((item) => item.status === 'ok').map((item) => ({ extensionName: item.extensionName, fileName: item.fileName })),
          failed: report.items
            .filter((item) => item.status !== 'ok')
            .map((item) => ({ extensionName: item.extensionName, fileName: item.fileName, status: item.status, message: item.message })),
          ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        };
      });
    })
  );

  server.registerTool(
    'onecdev_load_all_cfe',
    {
      title: 'Загрузить все расширения базы из CFE-файлов',
      description: [
        'Загружает в базу КАЖДОЕ расширение из .cfe-файлов каталога inputDir (имена восстанавливаются по манифесту cfe-dump.json).',
        'Операция необратима и требует confirm: true.',
        'При отказе на любом расширении загрузка ОСТАНАВЛИВАЕТСЯ: состояние сбойного расширения в базе неопределённо,',
        'остальные не трогаются. createMissing разрешает создавать в базе расширения, которых в ней ещё нет.',
        'Конфигурация БАЗЫ при загрузке не обновляется — примените изменения отдельно через applyToDatabase: true.',
        'XML-выгрузка проекта после загрузки перестаёт соответствовать базе: выполните импорт конфигураций.',
      ].join(' '),
      inputSchema: z.object({
        inputDir: z.string(),
        confirm: z.boolean(),
        createMissing: z.boolean().optional(),
        applyToDatabase: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ inputDir, confirm, createMissing, applyToDatabase }) => {
      // Проверяем значение, а не наличие поля: неявного согласия у необратимой
      // операции быть не должно.
      if (!confirm) {
        return gate.toolError(new Error(
          'Загрузка необратимо заменяет содержимое расширений в базе: текущее содержимое будет потеряно, '
          + 'а при сбое часть расширений всё равно окажется загруженной. '
          + 'Передайте confirm: true, чтобы подтвердить операцию.'
        ));
      }
      return gate.wrapAsync(async () => withConfigurationOperationLock(services.configurationOperationGuard, 'MCP: загрузка всех расширений из CFE', async () => {
        const result = await runLoadAllExtensionsFromCfe({
          workspaceFolder: services.workspaceFolder,
          outputChannel: services.outputChannel,
          secrets: services.projectSecretStorage,
          inputDir,
          createMissing: createMissing ?? false,
          silent: true,
        });
        const report = assertBatchReport(result.report, 'Пакетная загрузка расширений не выполнена.', result.failureReason);
        const loaded = report.items.filter((item) => item.status === 'ok').map((item) => item.extensionName);
        if (report.failedAt) {
          // Частичный отказ загрузки — исключение, а не «успех со списком»:
          // база в промежуточном состоянии, и штатным итогом это не является.
          throw new Error(
            `Загрузка остановлена на расширении "${report.failedAt.extensionName}" (файл ${report.failedAt.fileName}): `
            + 'состояние этого расширения в базе НЕОПРЕДЕЛЕНО (неудачная загрузка всё равно регистрирует расширение в базе). '
            + `stateUncertain: true; loaded: ${JSON.stringify(loaded)}; applied: []. `
            + 'Расширения после него не загружались, конфигурация базы не обновлялась.'
          );
        }

        const applied: string[] = [];
        if (applyToDatabase === true) {
          // Применение — по расширению на вызов через ТОТ ЖЕ путь, что у
          // одиночной загрузки: `/UpdateDBCfg -AllExtensions` применил бы и
          // расширения, которых мы не грузили.
          for (const extensionName of loaded) {
            let applyReason = '';
            const ok = await runApplyDatabaseConfiguration(
              buildCfApplyTarget(services.workspaceFolder.uri.fsPath, extensionName),
              services.workspaceFolder,
              services.outputChannel,
              services.projectSecretStorage,
              false,
              {
                silent: true,
                hooks: {
                  silent: true,
                  onFailureReason: reason => { applyReason = reason; },
                },
              }
            );
            if (!ok) {
              throw new Error(
                `Расширения загружены, но применение к базе не выполнено на "${extensionName}". `
                + `stateUncertain: true; loaded: ${JSON.stringify(loaded)}; applied: ${JSON.stringify(applied)}.`
                + `${formatFailureReason(applyReason)} Подробности — в журнале «1С Редактор».`
              );
            }
            applied.push(extensionName);
          }
        }
        // Конфигурация проекта НЕ помечается изменённой: файлы проекта не
        // менялись, а пометка заставила бы «обновить изменённые конфигурации»
        // залить СТАРЫЕ файлы обратно в базу поверх загруженного.
        return {
          inputDir,
          loaded,
          applied,
          notInDirectory: report.notInDirectory,
          ignoredFiles: report.ignoredFiles,
          // Имя расширения для этих файлов взято из ИМЕНИ ФАЙЛА, а не из
          // манифеста (`A_B.cfe` — это и `A:B`, и `A/B`): единственный признак,
          // что в базу могло уехать чужое поколение бэкапа.
          restoredByFileName: report.restoredByFileName,
          databaseConfigurationUpdated: applyToDatabase === true,
          projectSourcesOutdated: true,
        };
      }));
    }
  );

  server.registerTool(
    'onecdev_cfe_borrow',
    {
      title: 'Заимствовать объект в расширение',
      description: `Заимствует объект, форму или дочерний элемент из CF в CFE через CfeBorrowService. ${writePathHint}`,
      inputSchema: z.object({
        configRoot: z.string(),
        extensionRoot: z.string(),
        typeName: z.string(),
        objectName: z.string(),
        formName: z.string().optional(),
        childTag: z.string().optional(),
        childName: z.string().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ configRoot, extensionRoot: requestedRoot, typeName, objectName, formName, childTag, childName }) => gate.wrap(() => {
      const target = gate.resolveWorkspaceWriteTarget(requestedRoot);
      gate.assertOptionalPathInScope(configRoot, target, 'configRoot');
      const result = formName
        ? target.services.cfeBorrowService.borrowForm(configRoot, target.path, typeName, objectName, formName)
        : childTag && childName
          ? target.services.cfeBorrowService.borrowChild(configRoot, target.path, typeName, objectName, childTag, childName)
          : target.services.cfeBorrowService.borrowObject(configRoot, target.path, typeName, objectName);
      // CfeBorrowService сигналит провал исключением (перехват в wrap), а при
      // alreadyBorrowed возвращает пустой files — гейт по списку изменённых файлов.
      gate.afterMutationIfSucceeded(result.files, true, target.services);
      return result;
    })
  );

  server.registerTool(
    'onecdev_cfe_patch_method',
    {
      title: 'Добавить перехватчик метода CFE',
      description: [
        'Создаёт или дописывает BSL-модуль расширения перехватчиком &Перед/&После/&ИзменениеИКонтроль.',
        'path — канонический путь модуля расширения: Справочники.X.МодульОбъекта,',
        'Справочники.X.Форма.Y.МодульФормы, ОбщиеМодули.X. Модуль может пока отсутствовать.',
      ].join(' '),
      inputSchema: z.object({
        extensionPath: z.string(),
        path: z.string(),
        methodName: z.string(),
        interceptorType: z.enum(['Before', 'After', 'ModificationAndControl']),
        context: z.string().optional(),
        isFunction: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    ({ path: canonical, ...rest }) => gate.wrap(() => {
      const modulePath = canonicalToLegacyModulePath(canonical);
      // Модуль пишется в расширение, загруженное в проект: единица (объект или форма) обязана
      // быть в его дереве и проходить ту же проверку поддержки и захвата, что и UI (#54).
      gate.assertNodeContentEditable(paths.resolveNode(cfeModuleOwnerCanonical(canonical), rest.extensionPath));
      const result = services.cfePatchMethodService.addMethodInterceptor({ ...rest, modulePath });
      // Сервис бросает исключение при провале (перехват в wrap); дошли сюда — успех.
      gate.afterMutationIfSucceeded(result.changedFiles);
      return result;
    })
  );

  server.registerTool(
    'onecdev_cfe_diff',
    {
      title: 'Анализ расширения CFE',
      description: 'Возвращает состав расширения, заимствованные объекты, BSL-перехватчики и опционально проверку переноса #Вставка.',
      inputSchema: z.object({
        extensionPath: z.string(),
        configPath: z.string().optional(),
        mode: z.enum(['overview', 'transfer']).optional(),
      }),
    },
    (args) => gate.wrap(() => services.cfeDiffService.analyze(args))
  );

  server.registerTool(
    'onecdev_execute_command',
    {
      title: 'Выполнить команду расширения',
      description: 'Безопасный мост только для явно разрешённых команд расширения: refresh, importConfigurations, updateChangedConfigurations. '
        + 'importConfigurations выгружает конфигурации из базы в проект и перезаписывает локальные исходники; updateChangedConfigurations загружает изменения проекта в базу. '
        + 'Обе команды выбирают конфигурации без участия пользователя: '
        + 'configurations — имена конфигураций из onecdev_workspace_overview или из поля available прошлого ответа, без учёта регистра; '
        + 'all: true — все конфигурации (для updateChangedConfigurations — все изменённые). '
        + 'configurations и all взаимоисключающие и недопустимы для refresh. '
        + 'confirm: true обязательно для importConfigurations и подтверждает полную загрузку после отказа быстрой и ответ «Да» агенту Конфигуратора; '
        + 'для refresh недопустим. Без необходимого подтверждения возвращается decision-required с decision и continueWith. '
        + 'Без configurations и all единственная конфигурация выбирается автоматически, а при нескольких возвращается invalid-selection. '
        + `Ответ: command, outcome (${CONFIGURATION_COMMAND_STATUSES.join('|')}), result (true при done/no-changes), `
        + 'heldBy при busy — выполняющаяся операция, completed/stoppedAt/error при done/failed, decision при decision-required, warnings и lockSync при наличии, '
        + 'reason (selection-required|unknown-names)/message/available/unknown при invalid-selection.',
      inputSchema: z.object({
        command: z.enum(ALLOWED_COMMANDS),
        configurations: z.array(z.string()).optional(),
        all: z.boolean().optional(),
        confirm: z.boolean().optional(),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ command, configurations, all, confirm }) => {
      // Ошибки формы вызова отбиваются до команды: MCP никогда не должен
      // доходить до интерактивного выбора, а refresh целей не выбирает.
      if (command === 'onecdev.refresh') {
        if (configurations !== undefined || all !== undefined || confirm !== undefined) {
          return gate.toolError(new Error('Аргументы configurations, all и confirm не применимы к команде onecdev.refresh.'));
        }
        return gate.wrapAsync(async () => toExecuteCommandResponse(command, await executeAllowedCommand(command)));
      }
      const parsed = parseConfigurationSelectionArgs({ configurations, all, confirm });
      if (!parsed.ok) {
        return gate.toolError(new Error(parsed.error));
      }
      return gate.wrapAsync(async () => toExecuteCommandResponse(command, await executeAllowedCommand(command, parsed.request)));
    }
  );
}

/**
 * Отчёт прогона пакетной операции.
 *
 * Три случая — не итог, а отказ, и молчать о них нельзя: отчёта нет вовсе (CLI
 * не дошёл до его записи — например, платформа недоступна), отказ ДО старта
 * (`errors`: ни одного спавна Конфигуратора не было) и прерывание сигналом
 * (обработаны не все расширения). «Успехом с пустым результатом» агент принял
 * бы любой из них за штатный итог.
 */
function assertBatchReport(report: CfeBatchReport | undefined, failureMessage: string, failureReason = ''): CfeBatchReport {
  if (!report) {
    throw new Error(`${failureMessage}${formatFailureReason(failureReason)} Подробности — в журнале «1С Редактор».`);
  }
  const errors = report.errors ?? [];
  if (errors.length > 0 || report.interrupted) {
    const reason = formatFailureReason(failureReason).trim();
    throw new Error([failureMessage, ...errors, reason, 'Подробности — в журнале «1С Редактор».'].filter(Boolean).join(' '));
  }
  return report;
}

function formatFailureReason(reason: string): string {
  const trimmed = reason.trim().replace(/[.\s]+$/, '');
  return trimmed.replace(/^[\s\S]+$/, ' Причина: $&.');
}

/**
 * Берёт ОБЩИЙ guard операций над конфигурацией на время работы с базой —
 * тот же, что у команд импорта/обновления и хранилища: MCP-агент и пользователь
 * работают с одной базой, и параллельный запуск повредил бы данные. Валидация
 * входа выполняется внутри `action()`, то есть уже ПОСЛЕ захвата guard'а: при
 * занятом guard'е вызывающий получит «операция уже выполняется», а не
 * диагностику формата входа.
 */
async function withConfigurationOperationLock<T>(
  guard: ConfigurationOperationGuard,
  title: string,
  action: () => Promise<T>
): Promise<T> {
  const result = await guard.runExclusive(title, action);
  if (!result.acquired) {
    throw new Error(CONFIGURATION_OPERATION_BUSY_MESSAGE);
  }
  return result.value;
}

