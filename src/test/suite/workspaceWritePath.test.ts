import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findContainingWorkspaceRoot,
  resolveWritePathInsideRoot,
  resolveWritePathInsideRoots,
} from '../../infra/fs/WorkspaceWritePath';

/**
 * #174: путь записи от недоверенного клиента (MCP) обязан лежать внутри корня workspace.
 * Проверка — на реальных временных каталогах, включая симлинк наружу.
 */
suite('resolveWritePathInsideRoot — запись только внутри workspace (#174)', () => {
  let sandbox: string;
  let root: string;
  let outside: string;

  setup(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-write-path-')));
    root = path.join(sandbox, 'ws');
    outside = path.join(sandbox, 'outside');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(outside);
  });

  teardown(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('абсолютный путь внутри workspace (в том числе ещё не существующий) возвращается нормализованным', () => {
    const target = path.join(root, 'src', 'new', '..', 'epf');
    assert.strictEqual(resolveWritePathInsideRoot(target, root), path.join(root, 'src', 'epf'));
  });

  test('сам корень workspace допустим', () => {
    assert.strictEqual(resolveWritePathInsideRoot(root, root), root);
  });

  test('относительный путь отсчитывается от корня workspace, а не от cwd процесса', () => {
    assert.strictEqual(resolveWritePathInsideRoot(path.join('src', 'epf'), root), path.join(root, 'src', 'epf'));
  });

  test('абсолютный путь вне workspace отклоняется с понятной причиной', () => {
    assert.throws(
      () => resolveWritePathInsideRoot(path.join(outside, 'x'), root),
      (error: unknown) => error instanceof Error
        && error.message.includes(path.join(outside, 'x'))
        && error.message.includes(root)
        && error.message.includes('вне рабочего пространства'),
    );
  });

  test('выход через «..» отклоняется', () => {
    assert.throws(() => resolveWritePathInsideRoot(path.join('..', 'outside', 'x'), root), /вне рабочего пространства/);
  });

  test('соседний каталог с общим префиксом имени («ws-evil») не считается вложенным', () => {
    assert.throws(() => resolveWritePathInsideRoot(`${root}-evil`, root), /вне рабочего пространства/);
  });

  test('корень ФС как workspace: разделитель в конце корня не удваивается', () => {
    const fsRoot = path.parse(root).root;
    assert.strictEqual(resolveWritePathInsideRoot(root, fsRoot), root);
  });

  test('пустой путь отклоняется', () => {
    assert.throws(() => resolveWritePathInsideRoot('  ', root), /не задан/);
  });

  test('симлинк внутри workspace, ведущий наружу, отклоняется (и для несуществующего хвоста)', function () {
    const link = path.join(root, 'escape');
    try {
      fs.symlinkSync(outside, link, 'dir');
    } catch {
      // На Windows без прав разработчика симлинк не создать — сценарий там не воспроизводим.
      this.skip();
    }
    assert.throws(() => resolveWritePathInsideRoot(path.join(link, 'new', 'file.cf'), root), /вне рабочего пространства/);
  });

  test('висячий симлинк внутри workspace отклоняется, а не проверяется лексически', function () {
    const link = path.join(root, 'dangling');
    try {
      fs.symlinkSync(path.join(outside, 'absent'), link, 'dir');
    } catch {
      this.skip();
    }
    assert.throws(() => resolveWritePathInsideRoot(path.join(link, 'file.cf'), root));
  });

  test('корень workspace, заданный через симлинк, сравнивается по реальному пути', function () {
    const linkedRoot = path.join(sandbox, 'ws-link');
    try {
      fs.symlinkSync(root, linkedRoot, 'dir');
    } catch {
      this.skip();
    }
    const target = path.join(root, 'src', 'epf');
    assert.strictEqual(resolveWritePathInsideRoot(target, linkedRoot), target);
  });

  test('регистр букв пути: win32 не влияет на вложенность, linux учитывает', () => {
    // Несуществующий корень: на регистронезависимой ФС realpath схлопнул бы регистр
    // существующего пути и скрыл бы различие платформенных правил сравнения.
    const virtualRoot = path.join(sandbox, 'CaseRoot');
    const target = path.join(sandbox, 'caseroot', 'src', 'new');
    assert.strictEqual(resolveWritePathInsideRoot(target, virtualRoot, 'win32'), path.resolve(target));
    assert.throws(() => resolveWritePathInsideRoot(target, virtualRoot, 'linux'), /вне рабочего пространства/);
  });
});

suite('resolveWritePathInsideRoots — многопапочная рабочая область (#181)', () => {
  let sandbox: string;
  let projectA: string;
  let projectB: string;
  let nested: string;
  let outside: string;

  setup(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-write-roots-')));
    projectA = path.join(sandbox, 'project-a');
    projectB = path.join(sandbox, 'project-b');
    nested = path.join(projectA, 'nested');
    outside = path.join(sandbox, 'outside');
    fs.mkdirSync(path.join(projectA, 'src'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(projectB, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
  });

  teardown(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('абсолютный путь во второй папке проходит и возвращает владеющий корень', () => {
    const target = path.join(projectB, 'src', 'epf');
    assert.deepStrictEqual(resolveWritePathInsideRoots(target, [projectA, projectB]), {
      path: target,
      rootPath: projectB,
    });
    assert.strictEqual(resolveWritePathInsideRoot(target, [projectA, projectB]), target);
  });

  test('вложенный корень выбирается как самый глубокий владелец', () => {
    const target = path.join(nested, 'src');
    const result = resolveWritePathInsideRoots(target, [projectA, nested, projectB]);
    assert.strictEqual(result.path, target);
    assert.strictEqual(result.rootPath, nested);
    assert.strictEqual(
      resolveWritePathInsideRoots(path.join(projectA, 'other'), [projectA, nested]).rootPath,
      projectA
    );
    // Порядок корней не важен: более короткий предок не перебивает вложенный владельца.
    assert.strictEqual(
      resolveWritePathInsideRoots(path.join(nested, 'src'), [nested, projectA]).rootPath,
      nested
    );
  });

  test('дубликаты корней (в том числе алиас физического пути) не ломают выбор', () => {
    const target = path.join(projectA, 'src');
    assert.strictEqual(
      resolveWritePathInsideRoots(target, [projectA, projectA]).rootPath,
      projectA
    );
  });

  test('путь вне всех корней отклоняется с перечислением допустимых корней', () => {
    const target = path.join(outside, 'x');
    assert.throws(
      () => resolveWritePathInsideRoots(target, [projectA, projectB]),
      (error: unknown) => error instanceof Error
        && error.message.includes(target)
        && error.message.includes(projectA)
        && error.message.includes(projectB)
        && error.message.includes('вне рабочего пространства')
        && error.message.includes('Допустимые корни')
    );
  });

  test('относительный путь при нескольких корнях отклоняется как неоднозначный', () => {
    assert.throws(
      () => resolveWritePathInsideRoots(path.join('src', 'target'), [projectA, projectB]),
      (error: unknown) => error instanceof Error
        && error.message.includes('неоднозначен')
        && error.message.includes(projectA)
        && error.message.includes(projectB)
    );
  });

  test('пустой список корней отклоняется', () => {
    assert.throws(
      () => resolveWritePathInsideRoots(path.join(projectA, 'x'), []),
      /нет папок/
    );
    assert.strictEqual(findContainingWorkspaceRoot(path.join(projectA, 'x'), []), undefined);
  });

  test('findContainingWorkspaceRoot определяет владельца только для абсолютного пути внутри корней', () => {
    assert.strictEqual(findContainingWorkspaceRoot(path.join(projectA, 'x'), [projectA, projectB]), projectA);
    assert.strictEqual(findContainingWorkspaceRoot(path.join(nested, 'x'), [projectA, nested]), nested);
    assert.strictEqual(findContainingWorkspaceRoot(path.join(outside, 'x'), [projectA, projectB]), undefined);
    assert.strictEqual(findContainingWorkspaceRoot(path.join('src', 'x'), [projectA]), undefined);
  });
});
