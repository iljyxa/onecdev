import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ReportProgress } from '../../../domain/OperationProgress';
import { ConfigurationOperationGuard } from '../../../infra/process/ConfigurationOperationGuard';
import type { SecretStore } from '../../../infra/ai/AiSecretStorage';
import {
  ProjectContextRuntime,
  createNoopProjectHooks,
  type ProjectContextHooks,
} from '../../../ui/workspace/ProjectContextRuntime';
import type { ProjectId } from '../../../ui/workspace/ProjectContext';
import type { GitApiLike } from '../../../ui/git/gitExtensionApi';
import { DebugAdapterService } from '../../../ui/debug/DebugAdapterService';
import { createMapSecretStore } from './projectSecrets';

export const EXAMPLE_CF_220 = path.resolve(__dirname, '../../../../example/2.20/src/cf');
export const EXAMPLE_CFE_EVOLC_220 = path.resolve(__dirname, '../../../../example/2.20/src/cfe/EVOLC');
export const EXTENSION_ROOT_FOR_TESTS = path.resolve(__dirname, '../../../../');

export function createTempProject(
  parent: string,
  name: string,
  options: { readonly cf?: boolean; readonly cfe?: boolean } = {}
): string {
  const root = path.join(parent, name);
  fs.mkdirSync(root, { recursive: true });
  if (options.cf !== false) {
    fs.cpSync(EXAMPLE_CF_220, path.join(root, 'src', 'cf'), { recursive: true });
  }
  if (options.cfe) {
    fs.cpSync(EXAMPLE_CFE_EVOLC_220, path.join(root, 'src', 'cfe', 'EVOLC'), { recursive: true });
  }
  return root;
}

export function workspaceFolderOf(root: string, index = 0): vscode.WorkspaceFolder {
  return { uri: vscode.Uri.file(root), name: path.basename(root), index };
}

export function createFakeExtensionContext(
  storageRoot: string,
  secrets: SecretStore
): vscode.ExtensionContext {
  return {
    subscriptions: [],
    secrets,
    extensionUri: vscode.Uri.file(EXTENSION_ROOT_FOR_TESTS),
    globalStorageUri: vscode.Uri.file(path.join(storageRoot, 'global-storage')),
  } as unknown as vscode.ExtensionContext;
}

export interface CountingProjectHooks extends ProjectContextHooks {
  readonly counts: {
    configRootsChanged: number;
    gitMetadataRefresh: number;
    metadataChangesRefresh: number;
    actionsRefresh: number;
    openProperties: number;
    entriesReloaded: number;
    gitRootChanged: number;
    workingSetStatus: number;
    processingState: number;
    sourceFileChanged: number;
  };
}

export function createCountingHooks(): CountingProjectHooks {
  const counts = {
    configRootsChanged: 0,
    gitMetadataRefresh: 0,
    metadataChangesRefresh: 0,
    actionsRefresh: 0,
    openProperties: 0,
    entriesReloaded: 0,
    gitRootChanged: 0,
    workingSetStatus: 0,
    processingState: 0,
    sourceFileChanged: 0,
  };
  return {
    ...createNoopProjectHooks(),
    counts,
    onConfigRootsChanged: () => { counts.configRootsChanged += 1; },
    refreshGitMetadata: () => { counts.gitMetadataRefresh += 1; },
    refreshMetadataChanges: () => { counts.metadataChangesRefresh += 1; },
    refreshActionsView: () => { counts.actionsRefresh += 1; },
    openPropertiesByDefault: () => { counts.openProperties += 1; },
    onEntriesReloaded: () => { counts.entriesReloaded += 1; },
    onGitRootChanged: () => { counts.gitRootChanged += 1; },
    onWorkingSetStatusChanged: () => { counts.workingSetStatus += 1; },
    onProcessingStateChanged: () => { counts.processingState += 1; },
    onSourceFileChanged: () => { counts.sourceFileChanged += 1; },
  };
}

export interface TestRuntimeOptions {
  readonly id?: ProjectId;
  readonly secrets?: SecretStore;
  readonly hooks?: ProjectContextHooks;
  readonly outputLines?: string[];
  readonly guard?: ConfigurationOperationGuard;
  readonly getOtherProjectRoots?: () => readonly string[];
  readonly checkWriteTarget?: (
    targetPath: string,
    options?: { readonly replaceDirectory?: boolean }
  ) => void;
  readonly loadGitApi?: () => Promise<GitApiLike | undefined>;
  readonly storageRoot?: string;
  readonly runInitialReload?: (reload: (report?: ReportProgress) => Promise<void>) => Promise<void>;
}

export function createTestProjectRuntime(
  root: string,
  options: TestRuntimeOptions = {}
): { readonly runtime: ProjectContextRuntime; readonly outputLines: string[]; readonly hooks: ProjectContextHooks } {
  const outputLines = options.outputLines ?? [];
  const hooks = options.hooks ?? createCountingHooks();
  const storageRoot = options.storageRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-context-storage-'));
  const outputChannel = {
    appendLine: (line: string) => { outputLines.push(line); },
  } as unknown as vscode.OutputChannel;
  const runtime = new ProjectContextRuntime({
    id: options.id ?? 'project-test',
    folder: workspaceFolderOf(root),
    extensionContext: createFakeExtensionContext(storageRoot, options.secrets ?? createMapSecretStore()),
    outputChannel,
    operationGuard: options.guard ?? new ConfigurationOperationGuard(),
    hooks,
    loadGitApi: options.loadGitApi ?? (() => Promise.resolve(undefined)),
    describeAnalyzerBinary: () => ({ execPath: '', custom: false, installedVersion: undefined }),
    debugAdapter: new DebugAdapterService({
      storageDir: path.join(storageRoot, 'debug'),
      outputChannel,
    }),
    getOtherProjectRoots: options.getOtherProjectRoots,
    checkWriteTarget: options.checkWriteTarget,
    runInitialReload: options.runInitialReload,
  });
  return { runtime, outputLines, hooks };
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Условие не выполнено за отведённое время ожидания');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
