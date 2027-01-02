import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applySupportUpdate,
  disableSupport,
  parseSupportBinDocument,
  prepareSupportUpdate,
  readSupportProjectState,
  setConfigurationChangesAllowed,
  setObjectSupportMode,
  SupportPlatformService,
} from '../../infra/support';

/**
 * Стенд реальной платформы для сценария поддержки поставщика (issue #432).
 *
 * Запускается только явной командой `npm run test:scenario:support-platform`
 * (вне QA-гейта): создаёт временные копии `example/2.20/src/cf`, собирает
 * файлы поставки `.cf`/`.cfu` настоящим Конфигуратором и проверяет:
 *   - платформа принимает XML с изменённым вручную `ParentConfigurations.bin`
 *     (смена режима объекта `removed`/`editable`, запрет изменений и снятие с поддержки);
 *   - загрузку обновления из `.cfu` и `.cf`, включая конфликт слияния с
 *     сохранением локальной правки и приём результата слияния платформой;
 *   - пригодность созданных файлов поставки для обновления старой копии.
 */

const REPO_ROOT = path.resolve(__dirname, '../../..');
const EXAMPLE_CF = path.join(REPO_ROOT, 'example', '2.20', 'src', 'cf');

function findPlatform(): string {
  const explicit = process.env.SCENARIO_V8_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }
  const explicitDirs = process.env.SCENARIO_PLATFORM_DIRS?.trim();
  const dirs = explicitDirs
    ? explicitDirs.split(path.delimiter).map((item) => item.trim()).filter(Boolean)
    : [];
  if (dirs.length === 0) {
    const roots = process.platform === 'win32'
      ? ['C:/Program Files/1cv8', 'C:/Program Files (x86)/1cv8']
      : ['/opt/1cv8/x86_64', '/opt/1cv8', '/opt/1C/v8.3/x86_64'];
    for (const root of roots) {
      if (!fs.existsSync(root)) {
        continue;
      }
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^8\.(?:3\.27|5\.)/.test(entry.name)) {
          dirs.push(path.join(root, entry.name, 'bin'));
        }
      }
    }
    // Фикстура example/2.20 выгружена в формате 2.20: предпочитаем 8.3.27,
    // иначе 8.5 выгружает XML в формате 2.22 и даёт отличия формата.
    dirs.sort();
  }
  const executable = process.platform === 'win32' ? '1cv8.exe' : '1cv8';
  for (const dir of dirs) {
    const candidate = path.join(dir, executable);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Не найден 1cv8 для сценарного теста; задайте SCENARIO_V8_PATH или SCENARIO_PLATFORM_DIRS.');
}

function copyFixture(destination: string): void {
  fs.rmSync(destination, { recursive: true, force: true });
  fs.cpSync(EXAMPLE_CF, destination, { recursive: true });
}

function requireNonEmpty(filePath: string, what: string): void {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    throw new Error(`${what} не создан или пуст: ${filePath}`);
  }
}

async function main(): Promise<void> {
  const v8Path = findPlatform();
  const service = new SupportPlatformService({
    v8Path,
    log: (line) => console.log(line),
  });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-support-platform-'));
  const observations: Record<string, unknown> = {};
  try {
    console.log(`Платформа: ${v8Path}`);
    console.log(`Временный каталог: ${workspace}`);

    // 1. Смена режима поддержки объекта и приём XML платформой.
    const projectMode = path.join(workspace, 'project-mode');
    copyFixture(projectMode);
    const objectXml = path.join(projectMode, 'Documents', 'ПриходТовара.xml');
    const stateBefore = readSupportProjectState(projectMode);
    if (!stateBefore) {
      throw new Error('В фикстуре нет данных поддержки');
    }
    const objectUuid = /uuid="([0-9a-fA-F-]{36})"/.exec(fs.readFileSync(objectXml, 'utf-8').slice(0, 4096))?.[1].toLowerCase();
    if (!objectUuid) {
      throw new Error('Не найден uuid объекта ПриходТовара');
    }
    setObjectSupportMode({
      workspaceRoot: workspace,
      configRoot: projectMode,
      targetXmlPath: objectXml,
      mode: 'removed',
    });
    const parsedModeBin = parseSupportBinDocument(fs.readFileSync(path.join(projectMode, 'Ext/ParentConfigurations.bin'), 'utf-8'));
    if (!parsedModeBin.ok || parsedModeBin.document.records.find((record) => record.uuid === objectUuid)?.code !== 2) {
      throw new Error('Режим объекта не изменился на 2 в ParentConfigurations.bin');
    }
    const modeCf = path.join(workspace, 'mode-removed.cf');
    await service.createDistribution({ workDir: path.join(workspace, 'work-mode'), configRoot: projectMode, outputCf: modeCf });
    requireNonEmpty(modeCf, 'Файл поставки после смены режима');
    observations.modeEditAcceptedByPlatform = true;

    // 1b. Смена режима объекта на редактируемый (2 -> 1) и приём XML платформой.
    const projectEditable = path.join(workspace, 'project-editable');
    copyFixture(projectEditable);
    const editableXml = path.join(projectEditable, 'Catalogs', 'Контрагенты.xml');
    const editableState = readSupportProjectState(projectEditable);
    const editableUuid = /uuid="([0-9a-fA-F-]{36})"/.exec(
      fs.readFileSync(editableXml, 'utf-8').slice(0, 4096)
    )?.[1].toLowerCase();
    if (!editableUuid || !editableState
      || editableState.document.records.find((record) => record.uuid === editableUuid)?.code !== 2) {
      throw new Error('Ожидался объект Контрагенты в режиме removed (код 2)');
    }
    setObjectSupportMode({
      workspaceRoot: workspace,
      configRoot: projectEditable,
      targetXmlPath: editableXml,
      mode: 'editable',
    });
    const parsedEditableBin = parseSupportBinDocument(
      fs.readFileSync(path.join(projectEditable, 'Ext/ParentConfigurations.bin'), 'utf-8')
    );
    if (!parsedEditableBin.ok
      || parsedEditableBin.document.records.find((record) => record.uuid === editableUuid)?.code !== 1) {
      throw new Error('Режим объекта не изменился на 1 (editable) в ParentConfigurations.bin');
    }
    const editableCf = path.join(workspace, 'mode-editable.cf');
    await service.createDistribution({
      workDir: path.join(workspace, 'work-editable'),
      configRoot: projectEditable,
      outputCf: editableCf,
    });
    requireNonEmpty(editableCf, 'Файл поставки после смены режима на editable');
    observations.modeEditableAcceptedByPlatform = true;

    // 1c. Запрет изменений конфигурации (флаг в .bin) и приём XML платформой.
    const projectForbidden = path.join(workspace, 'project-forbidden');
    copyFixture(projectForbidden);
    setConfigurationChangesAllowed({
      workspaceRoot: workspace,
      configRoot: projectForbidden,
      allowed: false,
    });
    const forbiddenBin = parseSupportBinDocument(
      fs.readFileSync(path.join(projectForbidden, 'Ext/ParentConfigurations.bin'), 'utf-8')
    );
    if (!forbiddenBin.ok || !forbiddenBin.document.header.changesForbidden) {
      throw new Error('Флаг запрета изменений не установлен в ParentConfigurations.bin');
    }
    const forbiddenCf = path.join(workspace, 'forbid-changes.cf');
    await service.createDistribution({
      workDir: path.join(workspace, 'work-forbidden'),
      configRoot: projectForbidden,
      outputCf: forbiddenCf,
    });
    requireNonEmpty(forbiddenCf, 'Файл поставки после запрета изменений');
    observations.forbidChangesAcceptedByPlatform = true;

    // 2. Снятие конфигурации с поддержки и приём XML платформой.
    const projectDisabled = path.join(workspace, 'project-disabled');
    copyFixture(projectDisabled);
    disableSupport({ workspaceRoot: workspace, configRoot: projectDisabled });
    const disabledBin = parseSupportBinDocument(fs.readFileSync(path.join(projectDisabled, 'Ext/ParentConfigurations.bin'), 'utf-8'));
    if (!disabledBin.ok || disabledBin.document.records.length !== 0) {
      throw new Error('После снятия с поддержки .bin не пуст');
    }
    if (fs.existsSync(path.join(projectDisabled, 'Ext', 'ParentConfigurations'))) {
      throw new Error('После снятия с поддержки осталась копия поставщика');
    }
    const disabledCf = path.join(workspace, 'disabled-support.cf');
    await service.createDistribution({ workDir: path.join(workspace, 'work-disabled'), configRoot: projectDisabled, outputCf: disabledCf });
    requireNonEmpty(disabledCf, 'Файл поставки после снятия с поддержки');
    observations.disabledSupportAcceptedByPlatform = true;

    // 3. Файлы поставки старой и новой версий поставщика (.cf/.cfu).
    const oldCf = path.join(workspace, 'vendor-old.cf');
    await service.createDistribution({ workDir: path.join(workspace, 'work-old'), configRoot: EXAMPLE_CF, outputCf: oldCf });
    requireNonEmpty(oldCf, 'Старый файл поставки .cf');

    const vendorNew = path.join(workspace, 'vendor-new-src');
    copyFixture(vendorNew);
    const vendorConfigPath = path.join(vendorNew, 'Configuration.xml');
    const vendorConfig = fs.readFileSync(vendorConfigPath, 'utf-8');
    if (!vendorConfig.includes('<Version>0.0.0.2</Version>')) {
      throw new Error('Не найдена версия 0.0.0.2 в Configuration.xml фикстуры');
    }
    fs.writeFileSync(
      vendorConfigPath,
      vendorConfig.replace('<Version>0.0.0.2</Version>', '<Version>0.0.0.3</Version>'),
      'utf-8'
    );
    const vendorObjectPath = path.join(vendorNew, 'Documents', 'ПриходТовара.xml');
    const vendorObject = fs.readFileSync(vendorObjectPath, 'utf-8');
    if (!vendorObject.includes('<Comment/>')) {
      throw new Error('Не найдено свойство Comment в Documents/ПриходТовара.xml фикстуры');
    }
    fs.writeFileSync(
      vendorObjectPath,
      vendorObject.replace('<Comment/>', '<Comment>vendor 0.0.0.3</Comment>'),
      'utf-8'
    );
    const newCf = path.join(workspace, 'vendor-new.cf');
    const updateCfu = path.join(workspace, 'vendor-update.cfu');
    await service.createDistribution({
      workDir: path.join(workspace, 'work-new'),
      configRoot: vendorNew,
      outputCf: newCf,
      outputCfu: updateCfu,
      previousCf: oldCf,
    });
    requireNonEmpty(newCf, 'Новый файл поставки .cf');
    requireNonEmpty(updateCfu, 'Файл обновления .cfu');
    observations.distributionFilesCreated = { oldCf: fs.statSync(oldCf).size, newCf: fs.statSync(newCf).size, updateCfu: fs.statSync(updateCfu).size };

    const prepareUpdateProject = (name: string): { projectRoot: string; configRoot: string } => {
      const projectRoot = path.join(workspace, name);
      copyFixture(projectRoot);
      const state = readSupportProjectState(projectRoot);
      if (!state) {
        throw new Error(`В проекте ${name} нет данных поддержки`);
      }
      fs.mkdirSync(path.dirname(state.vendorCopyPath), { recursive: true });
      fs.copyFileSync(oldCf, state.vendorCopyPath);
      return { projectRoot, configRoot: projectRoot };
    };

    // 4. Загрузка .cfu без конфликтов: локальная правка editable-объекта сохраняется.
    const nonConflict = prepareUpdateProject('project-update-cfu');
    const localEditablePath = path.join(nonConflict.configRoot, 'AccumulationRegisters', 'ТоварыНаСкладах.xml');
    const localEditable = fs.readFileSync(localEditablePath, 'utf-8');
    fs.writeFileSync(
      localEditablePath,
      localEditable.replace(/(<AccumulationRegister[^>]*>)/, '$1\n\t<!-- local editable -->'),
      'utf-8'
    );
    const nonConflictPlan = await prepareSupportUpdate({
      workspaceRoot: workspace,
      configRoot: nonConflict.configRoot,
      vendorFile: updateCfu,
      workDir: path.join(workspace, 'prepare-nonconflict'),
      planFile: path.join(workspace, 'plan-nonconflict.json'),
      platform: service,
      log: (line) => console.log(line),
    });
    if (nonConflictPlan.plan.conflicts.length > 0) {
      throw new Error(
        `Неожиданные конфликты в сценарии без конфликтов: ${nonConflictPlan.plan.conflicts.map((entry) => entry.rel).join(', ')}`
      );
    }
    applySupportUpdate({ workspaceRoot: workspace, plan: nonConflictPlan.plan, conflictPolicy: 'fail' });
    if (!fs.readFileSync(path.join(nonConflict.configRoot, 'Configuration.xml'), 'utf-8').includes('<Version>0.0.0.3</Version>')) {
      throw new Error('Версия конфигурации не обновилась из .cfu');
    }
    if (!fs.readFileSync(vendorObjectPath, 'utf-8').includes('vendor 0.0.0.3')) {
      // Проверка фикстуры новой версии (не проекта).
      throw new Error('В новой версии поставщика нет ожидаемой правки');
    }
    if (!fs.readFileSync(path.join(nonConflict.configRoot, 'Documents', 'ПриходТовара.xml'), 'utf-8').includes('vendor 0.0.0.3')) {
      throw new Error('Правка поставщика не применилась из .cfu');
    }
    if (!fs.readFileSync(localEditablePath, 'utf-8').includes('local editable')) {
      throw new Error('Локальная правка editable-объекта потерялась при обновлении .cfu');
    }
    const updatedProjectCf = path.join(workspace, 'updated-project.cf');
    await service.createDistribution({
      workDir: path.join(workspace, 'work-updated'),
      configRoot: nonConflict.configRoot,
      outputCf: updatedProjectCf,
    });
    requireNonEmpty(updatedProjectCf, 'Файл поставки обновлённого проекта');
    observations.updateFromCfu = {
      conflicts: 0,
      vendorChangeApplied: true,
      localEditPreserved: true,
      platformAcceptedUpdatedProject: true,
    };

    // 5. Загрузка .cf с конфликтом и слиянием: сохраняются и локальная, и правка поставщика.
    const conflict = prepareUpdateProject('project-update-cf-conflict');
    const conflictObjectPath = path.join(conflict.configRoot, 'Documents', 'ПриходТовара.xml');
    const conflictObject = fs.readFileSync(conflictObjectPath, 'utf-8');
    fs.writeFileSync(
      conflictObjectPath,
      conflictObject.replace(/(<Document[^>]*>)/, '$1\n\t<!-- local conflict -->'),
      'utf-8'
    );
    const conflictPlan = await prepareSupportUpdate({
      workspaceRoot: workspace,
      configRoot: conflict.configRoot,
      vendorFile: newCf,
      workDir: path.join(workspace, 'prepare-conflict'),
      planFile: path.join(workspace, 'plan-conflict.json'),
      platform: service,
      log: (line) => console.log(line),
    });
    const conflictEntry = conflictPlan.plan.conflicts.find((entry) => entry.rel === 'Documents/ПриходТовара.xml');
    if (!conflictEntry) {
      throw new Error(
        `Ожидался конфликт Documents/ПриходТовара.xml, получено: ${conflictPlan.plan.conflicts.map((entry) => entry.rel).join(', ')}`
      );
    }
    applySupportUpdate({ workspaceRoot: workspace, plan: conflictPlan.plan, conflictPolicy: 'merge' });
    const mergedObject = fs.readFileSync(conflictObjectPath, 'utf-8');
    if (!mergedObject.includes('local conflict') || !mergedObject.includes('vendor 0.0.0.3')) {
      throw new Error('Слияние конфликта не сохранило обе правки');
    }
    if (!fs.readFileSync(path.join(conflict.configRoot, 'Configuration.xml'), 'utf-8').includes('<Version>0.0.0.3</Version>')) {
      throw new Error('Версия конфигурации не обновилась из .cf');
    }
    const mergedProjectCf = path.join(workspace, 'merged-project.cf');
    await service.createDistribution({
      workDir: path.join(workspace, 'work-merged'),
      configRoot: conflict.configRoot,
      outputCf: mergedProjectCf,
    });
    requireNonEmpty(mergedProjectCf, 'Файл поставки проекта после слияния конфликта');
    observations.updateFromCfConflict = {
      conflictFiles: [conflictEntry.rel],
      mergedWithLocalEdit: true,
      vendorChangeApplied: true,
      platformAcceptedMergedProject: true,
    };

    console.log('РЕЗУЛЬТАТ СЦЕНАРИЯ ПОДДЕРЖКИ:');
    console.log(JSON.stringify(observations, null, 2));
  } catch (error) {
    console.error('ОШИБКА СЦЕНАРИЯ ПОДДЕРЖКИ:', error instanceof Error ? error.stack ?? error.message : String(error));
    throw error;
  } finally {
    try {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (cleanupError) {
      console.warn(`Не удалось удалить временный каталог ${workspace}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
