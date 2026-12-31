import * as fs from 'fs';
import * as path from 'path';
import { createTempDir, removeTempDir } from '../tempDirectory';

/**
 * Временный проект сценарного теста: пустой каталог рабочей области (шаг
 * «инициализация проекта») и корни выгрузки `src/cf` / `src/cfe/<Имя>`.
 * Стенд копирует реальные фикстуры `example/2.20` только во временный каталог —
 * сами `example/` не изменяются.
 */
export interface ScenarioProject {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly extensionRoot: (extensionName: string) => string;
  /** Копирует основной корень фикстуры в `src/cf` (эмуляция импорта/пост-синхронизации). */
  copyMainFixture(fixtureRoot: string): void;
  copyExtensionFixture(extensionName: string, fixtureRoot: string): void;
  dispose(): void;
}

export function createScenarioProject(prefix = 'v8-scenario-'): ScenarioProject {
  const workspaceRoot = createTempDir(prefix);
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  return {
    workspaceRoot,
    configRoot,
    extensionRoot: (extensionName: string) => path.join(workspaceRoot, 'src', 'cfe', extensionName),
    copyMainFixture(fixtureRoot: string): void {
      fs.rmSync(configRoot, { recursive: true, force: true });
      fs.cpSync(fixtureRoot, configRoot, { recursive: true });
    },
    copyExtensionFixture(extensionName: string, fixtureRoot: string): void {
      const target = path.join(workspaceRoot, 'src', 'cfe', extensionName);
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(fixtureRoot, target, { recursive: true });
    },
    dispose: () => removeTempDir(workspaceRoot),
  };
}
