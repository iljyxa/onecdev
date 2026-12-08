import { createHash, randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { prepareHotkeysImport } from '../../../infra/bslTemplates/HotkeysImport';
import { JiraIssueService } from '../../../infra/bslTemplates/JiraIssueService';
import { jiraBaseUrl, type JiraIssue, type JiraSource } from '../../../infra/bslTemplates/JiraIssueSearch';
import { FileTemplateCatalogStore } from '../../../infra/bslTemplates/TemplateCatalogStore';
import type { BslTemplateCatalogWatcher } from '../../support/BslTemplateCatalogWatcher';

const SOURCES_KEY = 'bslTemplates.jira.sources';
const BINDINGS_KEY = 'bslTemplates.jira.bindings';

function tokenKey(source: JiraSource): string {
  const connection = [source.kind, source.baseUrl, source.kind === 'cloud' ? source.email : ''];
  const fingerprint = createHash('sha256').update(JSON.stringify(connection)).digest('hex');
  return 'onecdev.bslTemplates.jira.' + source.id + '.' + fingerprint;
}

function jiraErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sourceBindingsKey(folder: vscode.WorkspaceFolder | undefined, alias: string): string {
  return JSON.stringify([folder?.uri.toString() ?? '', alias.toLowerCase()]);
}

async function editSource(context: Pick<vscode.ExtensionContext, 'secrets'>, existing?: JiraSource): Promise<JiraSource | undefined> {
  const name = await vscode.window.showInputBox({ prompt: 'Название источника Jira', value: existing?.name });
  if (!name?.trim()) {
    return undefined;
  }
  const product = await vscode.window.showQuickPick([
    { label: 'Jira Cloud', product: 'cloud' as const, picked: existing?.kind === 'cloud' },
    { label: 'Jira Data Center', product: 'dataCenter' as const, picked: existing?.kind === 'dataCenter' },
  ], { placeHolder: 'Тип Jira' });
  if (!product) {
    return undefined;
  }
  const address = await vscode.window.showInputBox({
    prompt: 'Базовый адрес Jira или URL фильтра с параметром jql',
    value: existing?.baseUrl,
    validateInput(value) {
      try {
        const url = new URL(value);
        url.search = '';
        url.hash = '';
        jiraBaseUrl(url.href);
        return undefined;
      } catch (error) {
        return jiraErrorText(error);
      }
    },
  });
  if (!address) {
    return undefined;
  }
  const url = new URL(address);
  const jql = await vscode.window.showInputBox({
    prompt: 'JQL для списка задач',
    value: url.searchParams.get('jql') ?? existing?.jql,
    validateInput: value => value.trim() ? undefined : 'Введите JQL',
  });
  if (jql === undefined) {
    return undefined;
  }
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/issues\/?$/, '');
  const email = product.product === 'cloud' ? await vscode.window.showInputBox({
    prompt: 'Почта аккаунта Jira Cloud', value: existing?.kind === 'cloud' ? existing.email : undefined,
    validateInput: value => value.trim() ? undefined : 'Введите почту аккаунта',
  }) : undefined;
  if (product.product === 'cloud' && email === undefined) {
    return undefined;
  }
  const ttl = await askNumber('TTL в минутах. 0 — без кэша, -1 — бессрочно', existing?.ttlMinutes ?? 5, -1);
  if (ttl === undefined) {
    return undefined;
  }
  const timeout = await askNumber('Таймаут запроса в секундах', existing?.timeoutSeconds ?? 2, 1);
  if (timeout === undefined) {
    return undefined;
  }
  const refresh = await vscode.window.showQuickPick([
    { label: 'Выключить фоновое обновление', enabled: false, picked: !existing?.autoRefresh },
    { label: 'Включить фоновое обновление', enabled: true, picked: existing?.autoRefresh },
  ], { placeHolder: 'Автообновление при положительном TTL' });
  if (!refresh) {
    return undefined;
  }
  const common = {
    id: existing?.id ?? randomUUID(), name: name.trim(), baseUrl: jiraBaseUrl(url.href).href, jql: jql.trim(),
    ttlMinutes: ttl, timeoutSeconds: timeout, autoRefresh: refresh.enabled,
  };
  const updated: JiraSource = email === undefined
    ? { ...common, kind: 'dataCenter' }
    : { ...common, kind: 'cloud', email: email.trim() };
  const secretKey = tokenKey(updated);
  const savedToken = await context.secrets.get(secretKey);
  const token = await vscode.window.showInputBox({
    prompt: savedToken ? 'Новый токен Jira. Пустое значение сохраняет прежний токен' : 'Токен Jira',
    password: true, ignoreFocusOut: true,
    validateInput: value => savedToken || value.trim() ? undefined : 'Введите токен Jira',
  });
  if (token === undefined) {
    return undefined;
  }
  if (token.trim()) {
    await context.secrets.store(secretKey, token.trim());
  }
  return updated;
}

async function askNumber(prompt: string, value: number, min: number): Promise<number | undefined> {
  const answer = await vscode.window.showInputBox({
    prompt, value: String(value),
    validateInput: input => input.trim() && Number.isSafeInteger(Number(input)) && Number(input) >= min
      ? undefined : `Введите целое число от ${String(min)}`,
  });
  return answer === undefined ? undefined : Number(answer);
}

interface JiraPick extends vscode.QuickPickItem {
  issue: JiraIssue;
}

async function pickIssue(service: JiraIssueService, source: JiraSource): Promise<JiraIssue | undefined> {
  const picker = vscode.window.createQuickPick<JiraPick>();
  picker.title = source.name;
  picker.placeholder = 'Выберите задачу Jira';
  picker.matchOnDescription = true;
  picker.buttons = [{ iconPath: new vscode.ThemeIcon('refresh'), tooltip: 'Обновить список задач' }];
  const abort = new AbortController();
  let generation = 0;
  let disposed = false;
  const load = async (force: boolean) => {
    const current = ++generation;
    picker.busy = true;
    try {
      const snapshot = await service.list(source.id, { force, signal: abort.signal });
      if (disposed || current !== generation) {
        return;
      }
      const issues = [...snapshot.issues].sort((a, b) => Number(b.key === snapshot.lastKey) - Number(a.key === snapshot.lastKey));
      picker.items = issues.map(issue => ({ label: issue.key, description: issue.summary, issue }));
      picker.placeholder = snapshot.status === 'stale'
        ? `Устаревший список от ${new Date(snapshot.fetchedAt).toLocaleString()}: ${snapshot.reason}`
        : 'Выберите задачу Jira';
    } catch (error) {
      if (disposed || current !== generation) {
        return;
      }
      picker.items = [];
      picker.placeholder = `${jiraErrorText(error)}. Нажмите «Обновить» для повтора`;
    } finally {
      if (!disposed && current === generation) {
        picker.busy = false;
      }
    }
  };
  try {
    const choice = await new Promise<JiraIssue | undefined>(resolve => {
      picker.onDidHide(() => resolve(undefined));
      picker.onDidAccept(() => {
        const selected = picker.selectedItems.at(0);
        if (selected) {
          resolve(selected.issue);
        }
      });
      picker.onDidTriggerButton(() => void load(true));
      picker.show();
      void load(false);
    });
    if (choice) {
      await service.rememberIssue(source.id, choice.key);
    }
    return choice;
  } finally {
    disposed = true;
    abort.abort();
    picker.dispose();
  }
}

export function createBslTemplateIntegrations(
  context: Pick<vscode.ExtensionContext, 'globalState' | 'secrets' | 'subscriptions'>,
  catalog: Pick<BslTemplateCatalogWatcher, 'personalUri' | 'refresh'>
) {
  const sources = () => context.globalState.get<JiraSource[]>(SOURCES_KEY, []);
  const service = new JiraIssueService(source => context.secrets.get(tokenKey(source)), context.globalState);
  service.setSources(sources());
  context.subscriptions.push(context.secrets.onDidChange(({ key }) => {
    const source = sources().find(item => tokenKey(item) === key);
    if (source) {
      service.credentialsChanged(source.id);
    }
  }));
  const store = new FileTemplateCatalogStore();

  async function saveSources(next: JiraSource[]): Promise<void> {
    await context.globalState.update(SOURCES_KEY, next);
    service.setSources(next);
  }

  async function configure(): Promise<void> {
    const choice = await vscode.window.showQuickPick([
      { label: 'Добавить источник Jira', source: undefined },
      ...sources().map(source => ({ label: source.name, source })),
      { label: 'Настроить привязку псевдонима', bind: true },
    ], { placeHolder: 'Настроить источник Jira' });
    if (!choice) {
      return;
    }
    if ('bind' in choice) {
      const scope = await vscode.window.showQuickPick([
        { label: 'Личные и встроенные шаблоны', folder: undefined },
        ...(vscode.workspace.workspaceFolders ?? []).map(folder => ({ label: folder.name, folder })),
      ], { placeHolder: 'Откуда запускается шаблон?' });
      if (!scope) {
        return;
      }
      const alias = await vscode.window.showInputBox({ prompt: 'Псевдоним jiraSource в шаблоне' });
      if (alias?.trim()) {
        await requireSource(alias.trim(), scope.folder, true);
      }
      return;
    }
    const updated = await editSource(context, choice.source);
    if (updated) {
      await saveSources([...sources().filter(source => source.id !== updated.id), updated]);
      if (choice.source && tokenKey(choice.source) !== tokenKey(updated)) {
        await context.secrets.delete(tokenKey(choice.source));
      }
    }
  }

  async function requireSource(alias: string, folder?: vscode.WorkspaceFolder, choose = false): Promise<JiraSource | undefined> {
    if (folder && !vscode.workspace.isTrusted) {
      throw new Error('В ограниченном режиме Jira для проектных шаблонов недоступна');
    }
    const key = sourceBindingsKey(folder, alias);
    const bindings = context.globalState.get<Record<string, string>>(BINDINGS_KEY, {});
    if (!choose) {
      const configured = sources();
      const binding = configured.find(source => source.id === bindings[key]);
      const matched = binding ?? (folder ? undefined : configured.find(source => source.name.toLowerCase() === alias.toLowerCase()));
      if (matched) {
        return matched;
      }
    }
    const choice = await vscode.window.showQuickPick([
      ...sources().map(source => ({ label: source.name, source })),
      { label: 'Добавить источник Jira', source: undefined },
    ], { placeHolder: `Источник для «${alias}»` });
    if (!choice) {
      return undefined;
    }
    const selected = choice.source ?? await editSource(context);
    if (!selected) {
      return undefined;
    }
    if (!choice.source) {
      await saveSources([...sources(), selected]);
    }
    const current = context.globalState.get<Record<string, string>>(BINDINGS_KEY, {});
    await context.globalState.update(BINDINGS_KEY, { ...current, [key]: selected.id });
    return selected;
  }

  async function importHotkeys(): Promise<void> {
    const selectedFolders = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false,
      openLabel: 'Выбрать папку с comments.json или jira_sources.json' });
    const folder = selectedFolders?.at(0);
    if (!folder) {
      return;
    }
    const report = prepareHotkeysImport({
      comments: await readImportFile(vscode.Uri.joinPath(folder, 'comments.json')),
      jiraSources: await readImportFile(vscode.Uri.joinPath(folder, 'jira_sources.json')),
    });
    if (!report.templates.length && !report.sources.length && !report.skipped.length) {
      void vscode.window.showInformationMessage('В папке нет записей для импорта.');
      return;
    }
    const filename = catalog.personalUri.fsPath;
    const current = report.templates.length ? await store.read(filename) : undefined;
    if (current && (!current.result.ok || current.result.value.diagnostics.length)) {
      throw new Error('Исправьте ошибки личного каталога перед импортом');
    }
    const old = current?.result.ok ? current.result.value.file.templates : [];
    const oldSources = sources();
    const templateIds = new Set(old.map(entry => entry.id));
    const sourceIds = new Set(oldSources.map(entry => entry.id));
    const collisions = [
      ...report.templates.filter(entry => templateIds.has(entry.id)),
      ...report.sources.filter(entry => sourceIds.has(entry.id)),
    ];
    const reportText = [
      `Шаблоны (${String(report.templates.length)}): ${report.templates.map(template => template.name).join(', ')}`,
      `Источники Jira (${String(report.sources.length)}): ${report.sources.map(source => source.name).join(', ')}`,
      ...collisions.map(entry => 'Совпадение — ' + entry.name),
      ...report.skipped.map(message => 'Пропуск — ' + message),
      ...(report.shortcuts.length ? ['', 'Привязки для keybindings.json', JSON.stringify(report.shortcuts, null, 2)] : []),
    ].join('\n');
    const reportDoc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: reportText });
    await vscode.window.showTextDocument(reportDoc, { preview: true });
    if (!report.templates.length && !report.sources.length) {
      return;
    }
    const strategy = await vscode.window.showQuickPick(['Добавить новые записи', 'Обновить совпадающие записи'], { placeHolder: 'Как применить импорт?' });
    if (!strategy) {
      return;
    }
    const replace = strategy === 'Обновить совпадающие записи';
    if (report.sources.length && JSON.stringify(oldSources) !== JSON.stringify(sources())) {
      throw new Error('Источники Jira изменились. Запустите импорт повторно.');
    }
    if (report.templates.length) {
      if (vscode.workspace.textDocuments.some(doc => doc.uri.toString() === catalog.personalUri.toString() && doc.isDirty)) {
        throw new Error('Сохраните изменения личного каталога перед импортом');
      }
      await store.write(filename, { version: 1, templates: mergeById(old, report.templates, replace) }, current?.revision);
      await catalog.refresh(catalog.personalUri);
      if (report.sources.length && JSON.stringify(oldSources) !== JSON.stringify(sources())) {
        throw new Error('Шаблоны записаны, источники Jira изменились. Повторите импорт источников.');
      }
    }
    if (report.sources.length) {
      try {
        await saveSources(mergeById(sources(), report.sources, replace));
      } catch {
        throw new Error(report.templates.length
          ? 'Шаблоны записаны, сохранить источники Jira не удалось. Повторите импорт.'
          : 'Сохранить источники Jira не удалось. Повторите импорт.');
      }
    }
    void vscode.window.showInformationMessage('Импорт шаблонов завершён. Токены Jira вводятся в настройках источников.');
  }

  async function refreshJira(): Promise<void> {
    const source = await vscode.window.showQuickPick(sources().map(item => ({ label: item.name, item })),
      { placeHolder: 'Обновить источник Jira' });
    if (!source) {
      return;
    }
    const result = await service.list(source.item.id, { force: true, signal: new AbortController().signal });
    if (result.status === 'stale') {
      void vscode.window.showWarningMessage(result.reason);
    }
    else {void vscode.window.showInformationMessage(`Задачи обновлены: ${String(result.issues.length)}`);}
  }

  return {
    commands: { configureJira: configure, importHotkeys, refreshJira },
    async resolveIssue(alias: string, folder?: vscode.WorkspaceFolder): Promise<JiraIssue | undefined> {
      const source = await requireSource(alias, folder);
      return source && pickIssue(service, source);
    },
    dispose: () => service.dispose(),
  };
}

export function registerBslTemplateIntegrationCommands(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  integrations: ReturnType<typeof createBslTemplateIntegrations>,
  register = vscode.commands.registerCommand
): void {
  for (const [id, run] of Object.entries(integrations.commands)) {
    context.subscriptions.push(register('onecdev.bslTemplates.' + id, async () => {
      try {
        await run();
      } catch (error) {
        void vscode.window.showErrorMessage(jiraErrorText(error));
      }
    }));
  }
}

async function readImportFile(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
      return undefined;
    }
    throw error;
  }
}

function mergeById<T extends { id: string }>(current: readonly T[], imported: readonly T[], replace: boolean): T[] {
  const all = new Map(current.map(entry => [entry.id, entry]));
  for (const entry of imported) {
    if (replace || !all.has(entry.id)) {
      all.set(entry.id, entry);
    }
  }
  return [...all.values()];
}
