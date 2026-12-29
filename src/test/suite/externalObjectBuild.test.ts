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
});
