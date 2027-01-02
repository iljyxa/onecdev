import * as vscode from 'vscode';
import { isPathInsideConfigurationRoot } from '../../../infra/fs/PathKey';
import type { MetadataTreeProvider } from '../../tree/MetadataTreeProvider';
import type { MetadataNode } from '../../tree/TreeNode';
import { SELECTIVE_LOAD_TITLE } from '../../commands/ext/SelectiveLoadCommand';
import { buildNodeKey } from './nodeDtoBuilder';

export interface NavigatorToolbarItem {
  readonly id: string;
  readonly label: string;
  readonly enabled?: boolean;
  readonly children?: readonly NavigatorToolbarItem[];
}

export interface NavigatorToolbarContext {
  readonly busy: boolean;
  readonly standalone: { readonly configured: boolean; readonly state: string };
  readonly handoff: 'none' | 'available' | 'granted';
  readonly catalogOpen: boolean;
}

export interface NavigatorToolbarMenus {
  readonly update: readonly NavigatorToolbarItem[];
  readonly run: readonly NavigatorToolbarItem[];
  readonly more: readonly NavigatorToolbarItem[];
}

export function buildNavigatorToolbarMenus(context: NavigatorToolbarContext): NavigatorToolbarMenus {
  const action = (id: string, label: string, enabled = true): NavigatorToolbarItem => ({ id: `onecdev.${id}`, label, enabled });
  const group = (id: string, label: string, children: NavigatorToolbarItem[]): NavigatorToolbarItem => ({ id, label, children });
  const { configured, state } = context.standalone;
  const idle = state !== 'busy';
  const standalone = [action('standalone.configure', 'Настроить', idle)];
  if (configured) {
    standalone.push(
      action('standalone.start', 'Запустить', idle && state !== 'running'),
      action('standalone.restart', 'Перезапустить', idle),
      action('standalone.stop', 'Остановить', ['running', 'unresponsive', 'stale'].includes(state)),
      action('standalone.openWebClient', 'Открыть веб-клиент', idle),
      action('standalone.showLog', 'Открыть лог'),
    );
  }
  const debug = [action('debug.importAdapter', 'Импортировать архив адаптера отладки')];
  if (context.handoff === 'available') {
    debug.push(action('debug.handoffToAgent', 'Передать управление отладкой агенту'));
  }
  if (context.handoff === 'granted') {
    debug.push(action('debug.revokeHandoff', 'Отозвать управление отладкой у агента'));
  }
  return {
    update: [action('loadSelectedObjects', SELECTIVE_LOAD_TITLE, !context.busy)],
    run: [action('debug.start', 'Запустить отладку BSL', !context.busy)],
    more: [
      group('external', 'Внешние обработки и отчёты', [
        action('epf.create', 'Создать внешнюю обработку'),
        action('erf.create', 'Создать внешний отчёт'),
        action('externalObject.import', 'Добавить внешний объект в проект'),
      ]),
      group('standalone', 'Автономный сервер', standalone),
      group('templates', 'Шаблоны BSL', [
        action('bslTemplates.openPersonal', 'Открыть личный каталог шаблонов'),
        action('bslTemplates.openProject', 'Открыть проектный каталог шаблонов'),
        action('bslTemplates.hide', 'Настроить видимость шаблонов'),
        action('bslTemplates.previewCatalog', 'Предпросмотр шаблона из открытого каталога', context.catalogOpen),
        action('bslTemplates.importHotkeys', 'Импортировать шаблоны 1C Comment Hotkeys'),
        action('bslTemplates.configureJira', 'Настроить Jira'),
        action('bslTemplates.refreshJira', 'Обновить список задач Jira'),
      ]),
      group('debug', 'Отладка', debug),
      group('analyzer', 'BSL Analyzer', [action('bslBaseline.configure', 'Настроить baseline')]),
      group('configuration', 'Конфигурация и расширения', [
        action('connectExtension', 'Подключить расширение', !context.busy),
        action('configuration.validate', 'Валидировать конфигурацию', !context.busy),
        action('platformCheck.syntax', 'Синтаксический контроль платформой', !context.busy),
        action('platformCheck.configuration', 'Проверка конфигурации платформой', !context.busy),
        action('dumpConfigurationToCf', 'Выгрузить конфигурацию в CF', !context.busy),
        action('loadConfigurationFromCf', 'Загрузить конфигурацию из CF', !context.busy),
        action('dumpAllExtensionsToCfe', 'Выгрузить все расширения в CFE', !context.busy),
        action('loadAllExtensionsFromCfe', 'Загрузить все расширения из CFE', !context.busy),
      ]),
    ],
  };
}

export const TOOLBAR_ROOT_COMMANDS: ReadonlySet<string> = new Set([
  'onecdev.configuration.validate',
  'onecdev.platformCheck.syntax',
  'onecdev.platformCheck.configuration',
  'onecdev.dumpConfigurationToCf',
  'onecdev.loadConfigurationFromCf',
]);

export async function pickToolbarConfigurationRoot(tree: MetadataTreeProvider, selected: string | undefined): Promise<MetadataNode | undefined> {
  const roots = tree.getAutomationRoots()
    .flatMap(root => root.nodeKind === 'extensions-root' ? tree.getChildren(root) : [root])
    .filter(root => ['configuration', 'extension'].includes(root.nodeKind))
    .filter((root): root is MetadataNode & { xmlPath: string } => typeof root.xmlPath === 'string');
  const selectedRoot = roots.find(root => {
    const key = buildNodeKey(root, '');
    const parent = tree.getParent(root);
    const prefix = parent ? `${buildNodeKey(parent, '')}/` : '';
    return selected === `${prefix}${key}` || selected?.startsWith(`${prefix}${key}/`);
  });
  if (selectedRoot || roots.length === 1) {
    return selectedRoot ?? roots[0];
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === 'file') {
    const matching = roots.filter(root => isPathInsideConfigurationRoot(root.xmlPath, active.fsPath));
    if (matching.length === 1) {
      return matching[0];
    }
  }
  const picked = await vscode.window.showQuickPick(roots.map(root => ({
    label: root.textLabel, description: root.xmlPath, root,
  })), { title: 'Выберите конфигурацию или расширение' });
  return picked?.root;
}
