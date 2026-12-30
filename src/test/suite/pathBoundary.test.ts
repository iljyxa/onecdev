import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPathInsideConfigurationRoot, isPathInsideRoot } from '../../infra/fs/PathKey';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import { createTestProjectSecretStorage } from './support/projectSecrets';

const EXAMPLE_CF_XML = path.resolve(__dirname, '../../../example/2.21/src/cf/Configuration.xml');

suite('PathKey.isPathInsideRoot — границы пути проекта (issue #234)', () => {
  test('корень и потомок принадлежат корню, сосед с общим префиксом — нет', () => {
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project', 'linux'), true);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project/src/cf', 'linux'), true);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project-other', 'linux'), false);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project-other/src/cf', 'linux'), false);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a', 'linux'), false);
  });

  test('нормализация .. не выводит путь за корень', () => {
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project/../project/src/cf', 'linux'), true);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project/../project-other', 'linux'), false);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/other/../project-other', 'linux'), false);
  });

  test('корень тома и граница тома win32', () => {
    assert.strictEqual(isPathInsideRoot('C:\\', 'C:\\project\\src', 'win32'), true);
    assert.strictEqual(isPathInsideRoot('C:\\', 'C:\\', 'win32'), true);
    assert.strictEqual(isPathInsideRoot('C:\\project', 'C:\\project\\src', 'win32'), true);
    assert.strictEqual(isPathInsideRoot('C:\\project', 'C:\\project-other', 'win32'), false);
    assert.strictEqual(isPathInsideRoot('C:\\project', 'D:\\project\\src', 'win32'), false);
    assert.strictEqual(isPathInsideRoot('C:\\project', 'D:\\project', 'win32'), false);
    assert.strictEqual(isPathInsideRoot('C:\\project', 'C:\\project\\..\\project-other\\x', 'win32'), false);
    assert.strictEqual(isPathInsideRoot('\\\\server\\share\\project', '\\\\server\\share\\project\\src', 'win32'), true);
    assert.strictEqual(isPathInsideRoot('\\\\server\\share\\project', '\\\\server\\share\\project-other', 'win32'), false);
  });

  test('регистр учитывается по правилам платформы', () => {
    assert.strictEqual(isPathInsideRoot('C:\\Project', 'c:\\project\\src', 'win32'), true);
    assert.strictEqual(isPathInsideRoot('/a/Project', '/a/project/src', 'darwin'), true);
    assert.strictEqual(isPathInsideRoot('/a/Project', '/a/project/src', 'linux'), false);
    assert.strictEqual(isPathInsideRoot('/a/Project', '/a/Project/src', 'linux'), true);
    assert.strictEqual(isPathInsideRoot('C:\\Project', 'C:\\project\\src', 'linux'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Project', 'C:\\Project\\src', 'linux'), true);
  });

  test('win32-платформа применяет границы и к путям без диска', () => {
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project-other', 'win32'), false);
    assert.strictEqual(isPathInsideRoot('/a/project', '/a/project/src', 'win32'), true);
  });

  test('платформа по умолчанию — текущая ОС', () => {
    const root = path.join(os.tmpdir(), 'onecdev-boundary');
    assert.strictEqual(isPathInsideRoot(root, path.join(root, 'src', 'cf')), true);
  });

  test('isPathInsideConfigurationRoot проверяет файл относительно каталога Configuration.xml', () => {
    const configXml = '/a/project/src/cf/Configuration.xml';
    assert.strictEqual(isPathInsideConfigurationRoot(configXml, '/a/project/src/cf/Catalogs/X.xml', 'linux'), true);
    assert.strictEqual(isPathInsideConfigurationRoot(configXml, '/a/project/src/cfe/EVOLC/X.xml', 'linux'), false);
    assert.strictEqual(
      isPathInsideConfigurationRoot('C:\\project\\src\\cf\\Configuration.xml', 'c:\\project\\src\\cf\\Catalogs\\X.xml', 'win32'),
      true
    );
  });
});

suite('RepositoryService.findConfigRoot — граница корня workspace (issue #234)', () => {
  let parent: string;

  setup(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-repo-boundary-'));
  });

  teardown(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  function createConfiguration(projectRoot: string): string {
    const cfRoot = path.join(projectRoot, 'src', 'cf');
    fs.mkdirSync(cfRoot, { recursive: true });
    fs.copyFileSync(EXAMPLE_CF_XML, path.join(cfRoot, 'Configuration.xml'));
    return cfRoot;
  }

  test('выгрузка соседнего проекта с общим префиксом не считается корнем этого workspace', () => {
    const project = path.join(parent, 'project');
    const other = path.join(parent, 'project-other');
    const ownRoot = createConfiguration(project);
    const otherRoot = createConfiguration(other);
    const service = new RepositoryService(project, createTestProjectSecretStorage(project));

    assert.strictEqual(service.resolveTargetByXmlPath(path.join(otherRoot, 'Configuration.xml')), null);
    assert.ok(service.resolveTargetByXmlPath(path.join(ownRoot, 'Configuration.xml')));
  });
});
