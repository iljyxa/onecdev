import { Container } from '../../../Container';
import { ConfigurationChangeDetector } from '../../../infra/fs/ConfigurationChangeDetector';
import { ConfigurationCleanWindow } from '../../../infra/fs/ConfigurationCleanWindow';
import { UnloadedChangesScanner } from '../../../infra/cache/UnloadedChangesScanner';
import type { CommandServices } from '../../../ui/commands/_shared';
import type { MetadataTreeProvider } from '../../../ui/tree/MetadataTreeProvider';
import { WorkingSetFilterController } from '../../../ui/tree/WorkingSetFilterController';

/**
 * Состояние изменений собрано из настоящих компонентов Container. Полный bootstrap
 * регистрирует команды глобально, а тесты команд уже используют свою регистрацию.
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
  const container = Object.create(Container.prototype) as Pick<
    CommandServices, 'getChangedConfigurations' | 'markConfigurationsClean'
  > & { cleanWindowSettleTimer?: NodeJS.Timeout };
  Object.assign(container, {
    treeProvider,
    changeDetector: new ConfigurationChangeDetector(projectRoot),
    cleanWindow: new ConfigurationCleanWindow(),
    changedConfigurations: [],
    workingSetFilterController,
  });
  return {
    getChangedConfigurations: () => container.getChangedConfigurations(),
    markConfigurationsClean: (roots: string[]) => container.markConfigurationsClean(roots),
    dispose: () => {
      clearTimeout(container.cleanWindowSettleTimer);
      if (!filter) {
        workingSetFilterController.dispose();
      }
    },
  };
}
