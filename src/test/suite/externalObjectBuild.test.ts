import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExternalObjectService } from '../../infra/xml/ExternalObjectService';
import { renamePathWithRetries } from '../../infra/fs/PathRename';
import {
  buildExternalObject,
  buildExternalObjectSteps,
  type BuildExternalObjectResult,
} from '../../infra/xml/external/externalObjectBuild';
import { removeTempDir } from './support/tempDirectory';
import {
  installFakeBuildPlatform,
  readFakePlatformArgs,
} from './support/fakeExternalBuildPlatform';
import { createFakeOnecExecutable } from './support/onecParamStub';

/**
 * Фейковый Конфигуратор, который во время асинхронной сборки выполняет
 * переданный сценарий гонки, а затем записывает staged-результат.
 */
function installRacingBuildPlatform(root: string, raceScript: string): void {
  const binDir = path.join(root, '.fake-1cv8');
  fs.mkdirSync(binDir, { recursive: true });
  const handlerBody = [
    "const loadIndex = args.indexOf('/LoadExternalDataProcessorOrReportFromFiles');",
    'if (loadIndex < 0) { process.exit(0); }',
    'const source = args[loadIndex + 1];',
    'const target = args[loadIndex + 2];',
    raceScript,
    'fs.mkdirSync(path.dirname(target), { recursive: true });',
    "fs.writeFileSync(target, 'fake-external-object:' + path.basename(source));",
    'process.exit(0);',
  ].join('\n');
  const executable = createFakeOnecExecutable(binDir, handlerBody);
  fs.writeFileSync(
    path.join(root, 'env.json'),
    `\uFEFF${JSON.stringify({ default: { '--path': executable } })}`,
    'utf-8'
  );
}

suite('externalObjectBuild — сборка EPF/ERF из XML-исходников', () => {
  let root: string;
  let service: ExternalObjectService;
  let epfXml: string;

  setup(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-build-')));
    service = new ExternalObjectService();
    epfXml = service.createExternalDataProcessor({
      name: 'Обработка',
      outputDir: path.join(root, 'src', 'исходники с пробелом'),
    }).rootPath;
  });

  teardown(() => {
    removeTempDir(root);
  });

  test('buildExternalObjectSteps: CREATEINFOBASE и DESIGNER с отдельными аргументами путей', () => {
    const tmp = path.join(root, 'временный каталог');
    const source = path.join(root, 'Исходники', 'Обработка.xml');
    const target = path.join(tmp, 'result.epf');
    const db = path.join(tmp, 'db');
    assert.deepStrictEqual(buildExternalObjectSteps(tmp, source, target), [
      ['CREATEINFOBASE', `File="${db}";`],
      ['DESIGNER', '/F', db, '/LoadExternalDataProcessorOrReportFromFiles', source, target],
    ]);
  });

  test('успешная сборка EPF: результат, outcome/changedFiles, очистка temp, пути с пробелами и кириллицей', async () => {
    const { argsLog } = installFakeBuildPlatform(root);
    const outputFile = path.join(root, 'build с пробелом', 'Результат.epf');
    const result = await buildExternalObject({
      objectPath: epfXml,
      outputFile,
      projectRoot: root,
    });
    assert.deepStrictEqual(result satisfies BuildExternalObjectResult, {
      outcome: 'done',
      kind: 'epf',
      sourceFile: epfXml,
      outputFile,
      overwritten: false,
      changedFiles: [outputFile],
    });
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'fake-external-object:Обработка.xml');

    const calls = readFakePlatformArgs(argsLog);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0]?.[0], 'CREATEINFOBASE');
    assert.strictEqual(calls[1]?.[0], 'DESIGNER');
    assert.strictEqual(calls[1]?.[1], '/F');
    assert.ok(calls[1]?.includes('/LoadExternalDataProcessorOrReportFromFiles'));
    const loadIndex = calls[1]?.indexOf('/LoadExternalDataProcessorOrReportFromFiles') ?? -1;
    assert.strictEqual(calls[1]?.[loadIndex + 1], epfXml);
    const db = calls[1]?.[2] ?? '';
    assert.ok(!fs.existsSync(path.dirname(db)), 'временный каталог сборки должен удаляться');
  });

  test('успешная сборка ERF из каталога исходников и замена существующего файла', async () => {
    installFakeBuildPlatform(root);
    const report = service.createExternalReport({
      name: 'Отчёт',
      outputDir: path.join(root, 'erf-src'),
      withSkd: true,
    });
    const outputFile = path.join(root, 'out', 'Отчёт.erf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'старый файл');

    const result = await buildExternalObject({
      objectPath: path.dirname(report.rootPath),
      outputFile,
      overwrite: true,
      projectRoot: root,
    });
    assert.strictEqual(result.kind, 'erf');
    assert.strictEqual(result.overwritten, true);
    assert.deepStrictEqual(result.changedFiles, [outputFile]);
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'fake-external-object:Отчёт.xml');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['Отчёт.erf']);
  });

  test('валидация исходников: отсутствующий путь, повреждённый XML и ошибки валидации известного типа', async () => {
    const outputFile = path.join(root, 'out.epf');
    await assert.rejects(
      buildExternalObject({ objectPath: path.join(root, 'нет-такого'), outputFile, projectRoot: root }),
      /не найдены/
    );
    const broken = path.join(root, 'broken.xml');
    fs.writeFileSync(broken, '<broken>');
    await assert.rejects(
      buildExternalObject({ objectPath: broken, outputFile, projectRoot: root }),
      /MetaDataObject/
    );

    const xml = fs.readFileSync(epfXml, 'utf-8').replace('<Name>Обработка</Name>', '<Name>1Некорректное</Name>');
    fs.writeFileSync(epfXml, xml);
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      /Некорректное/
    );
    assert.ok(!fs.existsSync(outputFile));
  });

  test('проверка расширения результата по типу исходника', async () => {
    const outputFile = path.join(root, 'НеТотОтчёт.erf');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      /\.epf/
    );
    const withoutExt = path.join(root, 'без-расширения');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: withoutExt, projectRoot: root }),
      /\.epf/
    );
    assert.ok(!fs.existsSync(outputFile));
    assert.ok(!fs.existsSync(withoutExt));
  });

  test('защита существующего файла: без overwrite и при цели-каталоге платформа не запускается', async () => {
    const { argsLog } = installFakeBuildPlatform(root);
    const outputFile = path.join(root, 'existing.epf');
    fs.writeFileSync(outputFile, 'old');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      /уже существует/
    );
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'old');
    assert.deepStrictEqual(readFakePlatformArgs(argsLog), []);

    const dirTarget = path.join(root, 'папка.epf');
    fs.mkdirSync(dirTarget);
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: dirTarget, overwrite: true, projectRoot: root }),
      /каталогом/
    );
    assert.deepStrictEqual(readFakePlatformArgs(argsLog), []);
  });

  test('отсутствующая платформа: ошибка резолва, файл не создан', async () => {
    fs.writeFileSync(
      path.join(root, 'env.json'),
      JSON.stringify({ default: { '--path': path.join(root, 'нет', '1cv8') } }),
      'utf-8'
    );
    const outputFile = path.join(root, 'no-platform.epf');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      (error: unknown) => error instanceof Error && error.message.includes('Не найден исполняемый файл 1С')
    );
    assert.ok(!fs.existsSync(outputFile));
  });

  test('сбой платформы сохраняет существующий target и не оставляет staging', async () => {
    installFakeBuildPlatform(root, 'fail');
    const outputFile = path.join(root, 'out', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'old-content');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /Ошибка Конфигуратора \(DESIGNER\).*ошибка исходников/
    );
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'old-content');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
  });

  test('сбой rename при overwrite восстанавливает target из backup и убирает staging/temp', async () => {
    const { argsLog } = installFakeBuildPlatform(root);
    const outputFile = path.join(root, 'out', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'old-content');
    let publishAttempts = 0;
    const runtime = {
      renamePath: (from: string, to: string): void => {
        if (from.endsWith('.onecdev.part')) {
          publishAttempts += 1;
          throw new Error('EPERM: rename failed');
        }
        renamePathWithRetries(from, to);
      },
    };
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }, runtime),
      /EPERM: rename failed/
    );
    assert.strictEqual(publishAttempts, 1);
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'old-content');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
    const calls = readFakePlatformArgs(argsLog);
    const db = calls[1]?.[2] ?? '';
    assert.ok(db.length > 0);
    assert.ok(!fs.existsSync(path.dirname(db)), 'временный каталог сборки должен удаляться после отката');
  });

  test('гонка overwrite=false: появившийся во время сборки target не перезаписывается', async () => {
    const outputFile = path.join(root, 'race', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    installFakeBuildPlatform(root, 'race-output', outputFile);
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      /уже существует/
    );
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'race-created-target');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
  });

  test('exit 0 без непустого результата — ошибка с логом или без него', async () => {
    const missing = path.join(root, 'missing.epf');
    installFakeBuildPlatform(root, 'missing-output');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: missing, projectRoot: root }),
      /без файла результата.*пустой лог платформы/s
    );
    assert.ok(!fs.existsSync(missing));

    const empty = path.join(root, 'empty.epf');
    installFakeBuildPlatform(root, 'empty-output');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: empty, projectRoot: root }),
      /без файла результата/
    );
    assert.ok(!fs.existsSync(empty));
  });

  test('гонка overwrite: каталог на месте цели во время сборки отклоняется и сохраняется (#399)', async () => {
    const outputFile = path.join(root, 'race-dir', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    installRacingBuildPlatform(
      root,
      `
fs.rmSync(${JSON.stringify(outputFile)}, { force: true });
fs.mkdirSync(${JSON.stringify(outputFile)});
fs.writeFileSync(path.join(${JSON.stringify(outputFile)}, 'important.txt'), 'important');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /каталогом/
    );
    assert.ok(fs.lstatSync(outputFile).isDirectory());
    assert.strictEqual(fs.readFileSync(path.join(outputFile, 'important.txt'), 'utf-8'), 'important');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
  });

  test('гонка overwrite: изменившаяся цель во время сборки отклоняется, новый файл сохраняется', async () => {
    const outputFile = path.join(root, 'race-changed', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    installRacingBuildPlatform(
      root,
      `
fs.rmSync(${JSON.stringify(outputFile)}, { force: true });
fs.writeFileSync(${JSON.stringify(outputFile)}, 'changed-by-user');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /изменилась во время сборки/
    );
    assert.strictEqual(fs.readFileSync(outputFile, 'utf-8'), 'changed-by-user');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
  });

  test('гонка overwrite: исчезнувшая цель во время сборки отклоняется', async () => {
    const outputFile = path.join(root, 'race-deleted', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    installRacingBuildPlatform(
      root,
      `fs.rmSync(${JSON.stringify(outputFile)}, { force: true });`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /изменилась во время сборки/
    );
    assert.ok(!fs.existsSync(outputFile));
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), []);
  });

  test('гонка overwrite=false: каталог, появившийся на месте цели во время сборки, не удаляется', async () => {
    const outputFile = path.join(root, 'race-new-dir', 'target.epf');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    installRacingBuildPlatform(
      root,
      `
fs.mkdirSync(${JSON.stringify(outputFile)});
fs.writeFileSync(path.join(${JSON.stringify(outputFile)}, 'important.txt'), 'important');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      /каталогом/
    );
    assert.ok(fs.lstatSync(outputFile).isDirectory());
    assert.strictEqual(fs.readFileSync(path.join(outputFile, 'important.txt'), 'utf-8'), 'important');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(outputFile)), ['target.epf']);
  });

  test('цель вне корня проекта отклоняется до запуска платформы', async () => {
    const outside = path.join(root, '..', `${path.basename(root)}-outside-initial`);
    fs.mkdirSync(outside, { recursive: true });
    try {
      const outputFile = path.join(outside, 'out.epf');
      await assert.rejects(
        buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
        /вне проекта/
      );
      assert.ok(!fs.existsSync(outputFile));
    } finally {
      removeTempDir(outside);
    }
  });

  test('гонка: родительский каталог заменён симлинком наружу проекта — отказ до записи', async () => {
    const targetDir = path.join(root, 'race-symlink-out');
    const movedDir = path.join(root, 'race-symlink-out-moved');
    const outputFile = path.join(targetDir, 'target.epf');
    const outside = path.join(root, '..', `${path.basename(root)}-outside-race`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    try {
      installRacingBuildPlatform(
        root,
        `
fs.renameSync(${JSON.stringify(targetDir)}, ${JSON.stringify(movedDir)});
fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(targetDir)}, 'junction');
`
      );
      await assert.rejects(
        buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
        /вне проекта/
      );
      assert.ok(!fs.existsSync(path.join(outside, 'target.epf')));
      assert.strictEqual(fs.readFileSync(path.join(movedDir, 'target.epf'), 'utf-8'), 'old');
    } finally {
      removeTempDir(outside);
    }
  });

  test('гонка: родительский каталог заменён симлинком внутри проекта — отказ', async () => {
    const targetDir = path.join(root, 'race-symlink-in');
    const movedDir = path.join(root, 'race-symlink-in-moved');
    const outputFile = path.join(targetDir, 'target.epf');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    installRacingBuildPlatform(
      root,
      `
fs.renameSync(${JSON.stringify(targetDir)}, ${JSON.stringify(movedDir)});
fs.symlinkSync(${JSON.stringify(movedDir)}, ${JSON.stringify(targetDir)}, 'junction');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /Родительский каталог цели сборки изменился/
    );
    assert.ok(fs.lstatSync(targetDir).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(path.join(movedDir, 'target.epf'), 'utf-8'), 'old');
    assert.deepStrictEqual(fs.readdirSync(movedDir), ['target.epf']);
  });

  test('гонка: родительский каталог заменён другим каталогом — отказ, содержимое не тронуто', async () => {
    const targetDir = path.join(root, 'race-parent-replaced');
    const movedDir = path.join(root, 'race-parent-replaced-old');
    const outputFile = path.join(targetDir, 'target.epf');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    installRacingBuildPlatform(
      root,
      `
fs.renameSync(${JSON.stringify(targetDir)}, ${JSON.stringify(movedDir)});
fs.mkdirSync(${JSON.stringify(targetDir)});
fs.writeFileSync(path.join(${JSON.stringify(targetDir)}, 'marker.txt'), 'marker');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /Родительский каталог цели сборки изменился/
    );
    assert.strictEqual(fs.readFileSync(path.join(movedDir, 'target.epf'), 'utf-8'), 'old');
    assert.deepStrictEqual(fs.readdirSync(targetDir), ['marker.txt']);
    assert.strictEqual(fs.readFileSync(path.join(targetDir, 'marker.txt'), 'utf-8'), 'marker');
  });

  test('гонка: удалённый родительский каталог и появившийся новый — отказ', async () => {
    const removedDir = path.join(root, 'race-parent-removed');
    const removedOutput = path.join(removedDir, 'target.epf');
    fs.mkdirSync(removedDir, { recursive: true });
    fs.writeFileSync(removedOutput, 'old');
    installRacingBuildPlatform(root, `fs.rmSync(${JSON.stringify(removedDir)}, { recursive: true, force: true });`);
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: removedOutput, overwrite: true, projectRoot: root }),
      /Родительский каталог цели сборки изменился/
    );
    assert.ok(!fs.existsSync(removedDir));

    const appearedDir = path.join(root, 'race-parent-appeared');
    const appearedOutput = path.join(appearedDir, 'target.epf');
    installRacingBuildPlatform(
      root,
      `
fs.mkdirSync(${JSON.stringify(appearedDir)});
fs.writeFileSync(path.join(${JSON.stringify(appearedDir)}, 'marker.txt'), 'marker');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile: appearedOutput, overwrite: true, projectRoot: root }),
      /Родительский каталог цели сборки изменился/
    );
    assert.deepStrictEqual(fs.readdirSync(appearedDir), ['marker.txt']);
    assert.ok(!fs.existsSync(appearedOutput));
  });

  test('гонка: цель заменена симлинком на каталог — отклоняется как необычный файл', async () => {
    const targetDir = path.join(root, 'race-target-link');
    const outputFile = path.join(targetDir, 'target.epf');
    const otherDir = path.join(root, 'race-target-link-other');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    fs.writeFileSync(path.join(otherDir, 'keep.txt'), 'keep');
    installRacingBuildPlatform(
      root,
      `
fs.rmSync(${JSON.stringify(outputFile)}, { force: true });
fs.symlinkSync(${JSON.stringify(otherDir)}, ${JSON.stringify(outputFile)}, 'junction');
`
    );
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }),
      /не является обычным файлом/
    );
    assert.ok(fs.lstatSync(outputFile).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(path.join(otherDir, 'keep.txt'), 'utf-8'), 'keep');
    assert.deepStrictEqual(fs.readdirSync(targetDir), ['target.epf']);
  });

  test('ошибка ФС при проверке цели не проглатывается', async () => {
    const outputFile = path.join(root, 'bad\0.epf');
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, projectRoot: root }),
      (error: unknown) =>
        error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_INVALID_ARG_VALUE'
    );
  });

  test('гонка внутри публикации: каталог вместо цели перед backup восстанавливается целиком', async () => {
    installFakeBuildPlatform(root);
    const targetDir = path.join(root, 'publish-dir');
    const outputFile = path.join(targetDir, 'target.epf');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    const runtime = {
      renamePath: (from: string, to: string): void => {
        if (from === outputFile && to.endsWith('.onecdev.backup')) {
          fs.rmSync(outputFile, { force: true });
          fs.mkdirSync(outputFile);
          fs.writeFileSync(path.join(outputFile, 'important.txt'), 'keep');
        }
        renamePathWithRetries(from, to);
      },
    };
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }, runtime),
      /каталогом/
    );
    assert.ok(fs.lstatSync(outputFile).isDirectory());
    assert.strictEqual(fs.readFileSync(path.join(outputFile, 'important.txt'), 'utf-8'), 'keep');
    assert.deepStrictEqual(fs.readdirSync(targetDir), ['target.epf']);
  });

  test('гонка внутри публикации: исчезнувший backup не приводит к падению удаления', async () => {
    installFakeBuildPlatform(root);
    const targetDir = path.join(root, 'publish-missing-backup');
    const outputFile = path.join(targetDir, 'target.epf');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(outputFile, 'old');
    const runtime = {
      renamePath: (from: string, to: string): void => {
        if (from === outputFile && to.endsWith('.onecdev.backup')) {
          renamePathWithRetries(from, to);
          fs.rmSync(to, { force: true });
          return;
        }
        renamePathWithRetries(from, to);
      },
    };
    await assert.rejects(
      buildExternalObject({ objectPath: epfXml, outputFile, overwrite: true, projectRoot: root }, runtime),
      /изменилась во время сборки/
    );
    assert.ok(!fs.existsSync(outputFile));
    assert.deepStrictEqual(fs.readdirSync(targetDir), []);
  });
});
