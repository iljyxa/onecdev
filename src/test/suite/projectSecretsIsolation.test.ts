import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { resolveConnectionFromSettings } from '../../ui/commands/ext/ExtensionCommandRunner';
import { createMapSecretStore, createTestProjectSecretStorage } from './support/projectSecrets';

function writeEnvJson(root: string): void {
  fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({
    default: {
      '--ibconnection': `/F${path.join(root, 'ib')}`,
      '--db-user': 'Admin',
      '--db-pwd': 'legacy-pwd',
    },
  }), 'utf-8');
}

suite('Секреты проекта привязаны к папке (issue #234)', () => {
  let parent: string;
  let folderA: string;
  let folderB: string;
  let sharedStore: ReturnType<typeof createMapSecretStore>;
  let secretsA: ProjectSecretStorage;
  let secretsB: ProjectSecretStorage;

  setup(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-secrets-paths-'));
    folderA = path.join(parent, 'project-a');
    folderB = path.join(parent, 'project-b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    writeEnvJson(folderA);
    writeEnvJson(folderB);
    sharedStore = createMapSecretStore();
    secretsA = createTestProjectSecretStorage(folderA, sharedStore);
    secretsB = createTestProjectSecretStorage(folderB, sharedStore);
  });

  teardown(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test('старый пароль доступен по прежнему ключу SecretStorage', async () => {
    const originalRoot = '/Workspace/OneC Project';
    const legacyKey = `onecdev.env.${crypto.createHash('sha1').update(originalRoot).digest('hex')}.dbPassword`;
    sharedStore.map.set(legacyKey, 'old-password');
    const storage = new ProjectSecretStorage(sharedStore, originalRoot);

    assert.strictEqual(await storage.getDbPassword(), 'old-password');

    await storage.setDbPassword('new-password');
    assert.strictEqual(sharedStore.map.get(legacyKey), 'new-password');
    assert.deepStrictEqual([...sharedStore.map.keys()], [legacyKey]);
  });

  test('одинаковые env.json в A и B читают разные пароли вперемешку', async () => {
    await secretsA.setDbPassword('pwd-a');
    await secretsB.setDbPassword('pwd-b');

    const [firstA, firstB] = await Promise.all([
      resolveConnectionFromSettings(path.join(folderA, 'env.json'), secretsA),
      resolveConnectionFromSettings(path.join(folderB, 'env.json'), secretsB),
    ]);
    assert.strictEqual(firstA.password, 'pwd-a');
    assert.strictEqual(firstB.password, 'pwd-b');

    const [secondB, secondA] = await Promise.all([
      resolveConnectionFromSettings(path.join(folderB, 'env.json'), secretsB),
      resolveConnectionFromSettings(path.join(folderA, 'env.json'), secretsA),
    ]);
    assert.strictEqual(secondA.password, 'pwd-a');
    assert.strictEqual(secondB.password, 'pwd-b');

    await assert.rejects(
      resolveConnectionFromSettings(path.join(parent, 'missing', 'env.json'), secretsA),
      /Не найден env\.json/
    );
  });

  test('без сохранённого секрета используется legacy-пароль своего env.json', async () => {
    const connectionA = await resolveConnectionFromSettings(path.join(folderA, 'env.json'), secretsA);
    const connectionB = await resolveConnectionFromSettings(path.join(folderB, 'env.json'), secretsB);

    assert.strictEqual(connectionA.password, 'legacy-pwd');
    assert.strictEqual(connectionB.password, 'legacy-pwd');
  });
});
