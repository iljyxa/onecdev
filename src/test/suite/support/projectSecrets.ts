import type { SecretStore } from '../../../infra/ai/AiSecretStorage';
import { ProjectSecretStorage } from '../../../infra/environment/ProjectSecretStorage';

/** Map-хранилище секретов для тестов без Extension Host. */
export function createMapSecretStore(): SecretStore & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => {
      map.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      map.delete(key);
      return Promise.resolve();
    },
  };
}

export function createTestProjectSecretStorage(
  workspaceRoot: string,
  store: SecretStore = createMapSecretStore()
): ProjectSecretStorage {
  return new ProjectSecretStorage(store, workspaceRoot);
}
