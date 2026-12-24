import { ConfigurationChangeDetector } from '../../../infra/fs/ConfigurationChangeDetector';
import { ConfigurationCleanWindow } from '../../../infra/fs/ConfigurationCleanWindow';
import { UnloadedChangesScanner } from '../../../infra/cache/UnloadedChangesScanner';
import type { MetadataTreeProvider } from '../../../ui/tree/MetadataTreeProvider';
import { WorkingSetFilterController } from '../../../ui/tree/WorkingSetFilterController';
import { ProjectChangeState } from '../../../ui/workspace/ProjectChangeState';

/**
 * Состояние изменений собрано из настоящих компонентов контекста проекта.
 * Полный bootstrap регистрирует команды глобально, а тесты команд уже используют
 * свою регистрацию.
 */
export function createConfigurationChangeStateHarness(
  projectRoot: string,
  treeProvider: Pick<MetadataTreeProvider, 'getEntries' | 'setWorkingSetFilter'>,
  filter?: WorkingSetFilterController
) {
  const workingSetFilterController = filter ?? new WorkingSetFilterController({
    scanner: new UnloadedChangesScanner(projectRoot),
    treeProvider,
    onDidChangeStatus: () => undefined,
  });
  const fullTreeProvider = {
    ...treeProvider,
    refresh: () => undefined,
    refreshCacheForFiles: () => false,
    refreshDecorations: () => undefined,
  };
  const state = new ProjectChangeState({
    treeProvider: fullTreeProvider,
    changeDetector: new ConfigurationChangeDetector(projectRoot),
    cleanWindow: new ConfigurationCleanWindow(),
    workingSetFilterController,
    log: () => undefined,
    setContext: () => undefined,
    refreshGitMetadata: () => undefined,
    refreshMetadataChanges: () => undefined,
  });
  return {
    getChangedConfigurations: () => state.getChangedConfigurations(),
    markConfigurationsClean: (roots: string[]) => state.markConfigurationsClean(roots),
    dispose: () => {
      state.dispose();
      if (!filter) {
        workingSetFilterController.dispose();
      }
    },
  };
}
