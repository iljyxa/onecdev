import * as assert from 'assert';
import {
  buildSupportConflictChoiceItems,
  describeSupportConflict,
  resolveSupportConflictChoices,
} from '../../ui/commands/support/SupportConflictPrompt';
import type {
  SupportMergeChoice,
  SupportMergePlan,
  SupportMergePlanEntry,
} from '../../infra/support/SupportMergePlanner';
import { buildSupportCompareCliArgs, buildSupportDistributionCliArgs, buildSupportPrepareUpdateCliArgs, buildSupportApplyCliArgs } from '../../ui/commands/support/SupportCommandRunner';

function entry(overrides: Partial<SupportMergePlanEntry> = {}): SupportMergePlanEntry {
  return {
    rel: 'Catalogs/Объект.xml',
    canonicalRel: 'Catalogs/Объект.xml',
    objectKey: 'Catalogs/Объект',
    objectLabel: 'Catalogs/Объект',
    kind: 'xml',
    action: 'conflict-write',
    conflict: true,
    canMerge: true,
    baseHash: 'b',
    localHash: 'l',
    vendorHash: 'v',
    ...overrides,
  };
}

function planWith(conflicts: readonly SupportMergePlanEntry[]): SupportMergePlan {
  return {
    version: 1,
    configRoot: '/cfg',
    baseXmlDir: '/base',
    targetXmlDir: '/target',
    oldVendorCf: '/old.cf',
    newVendorCf: '/new.cf',
    vendorName: 'V',
    baseVersion: '1',
    targetVersion: '2',
    entries: conflicts,
    conflicts,
    autoChanges: [],
    skippedRemoved: [],
    objects: [],
  };
}

suite('UI поддержки — диалог конфликтов и аргументы внутреннего CLI', () => {
  test('describeSupportConflict описывает вид конфликта и объект', () => {
    assert.ok(describeSupportConflict(entry({ conflictKind: 'modified' })).includes('изменён и локально, и поставщиком'));
    assert.ok(describeSupportConflict(entry({ conflictKind: 'added' })).includes('добавлен и локально, и поставщиком'));
    assert.ok(describeSupportConflict(entry({ conflictKind: 'deleted-by-vendor' })).includes('удалён поставщиком'));
    assert.ok(describeSupportConflict(entry({ conflictKind: 'deleted-locally' })).includes('удалён локально'));
    assert.ok(describeSupportConflict(entry()).includes('конфликт'));
    assert.ok(describeSupportConflict(entry({ conflictKind: 'custom' as SupportMergePlanEntry['conflictKind'] })).includes('custom'));
  });

  test('buildSupportConflictChoiceItems: merge доступен только для текстового conflict-write', () => {
    const mergeable = buildSupportConflictChoiceItems(entry());
    assert.deepStrictEqual(
      mergeable.map((item) => item.choice),
      ['take-vendor', 'keep-own', 'merge', 'cancel']
    );
    const binary = buildSupportConflictChoiceItems(entry({ canMerge: false }));
    assert.deepStrictEqual(binary.map((item) => item.choice), ['take-vendor', 'keep-own', 'cancel']);
    const deleteConflict = buildSupportConflictChoiceItems(entry({ action: 'conflict-delete', canMerge: true }));
    assert.deepStrictEqual(deleteConflict.map((item) => item.choice), ['take-vendor', 'keep-own', 'cancel']);
  });

  test('resolveSupportConflictChoices собирает решения, отменяется и отвергает недоступный выбор', async () => {
    const first = entry({ rel: 'A.xml' });
    const second = entry({ rel: 'B.xml', canMerge: false, conflictKind: 'added' });
    const plan = planWith([first, second]);
    const asked: string[] = [];
    const decisions = await resolveSupportConflictChoices(plan, (conflict, items) => {
      asked.push(conflict.rel);
      const desired: SupportMergeChoice = conflict.rel === 'A.xml' ? 'merge' : 'keep-own';
      return Promise.resolve(items.find((item) => item.choice === desired));
    });
    assert.deepStrictEqual(asked, ['A.xml', 'B.xml']);
    assert.deepStrictEqual(decisions, { 'A.xml': 'merge', 'B.xml': 'keep-own' });

    const cancelled = await resolveSupportConflictChoices(plan, () => Promise.resolve(undefined));
    assert.strictEqual(cancelled, undefined);
    const explicitCancel = await resolveSupportConflictChoices(
      plan,
      (_conflict, items) => Promise.resolve(items.find((item) => item.choice === 'cancel'))
    );
    assert.strictEqual(explicitCancel, undefined);
    await assert.rejects(
      () => resolveSupportConflictChoices(planWith([second]), () => Promise.resolve({
        label: 'Объединить',
        description: '',
        choice: 'merge',
      })),
      /Недоступное решение для конфликта B\.xml/
    );
    assert.deepStrictEqual(await resolveSupportConflictChoices(planWith([]), () => Promise.resolve(undefined)), {});
  });

  test('построители аргументов внутреннего CLI UI', () => {
    const workspaceFolder = { uri: { fsPath: 'C:\\workspace' } } as never;
    assert.deepStrictEqual(
      buildSupportCompareCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        vendorFile: 'C:\\vendor.cfu',
        planFile: 'C:\\plan.json',
        workDir: 'C:\\work',
        v8Path: 'C:\\1cv8.exe',
      }),
      [
        'support-compare', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-VendorFile', 'C:\\vendor.cfu', '-PlanFile', 'C:\\plan.json',
        '-WorkDir', 'C:\\work', '-V8Path', 'C:\\1cv8.exe',
      ]
    );
    assert.deepStrictEqual(
      buildSupportCompareCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        planFile: 'C:\\plan.json',
      }),
      ['support-compare', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace', '-PlanFile', 'C:\\plan.json']
    );
    assert.deepStrictEqual(
      buildSupportPrepareUpdateCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        updateFile: 'C:\\vendor.cfu',
        planFile: 'C:\\plan.json',
      }),
      [
        'support-prepare-update', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-UpdateFile', 'C:\\vendor.cfu', '-PlanFile', 'C:\\plan.json',
      ]
    );
    assert.deepStrictEqual(
      buildSupportApplyCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        planFile: 'C:\\plan.json',
      }, 'C:\\decisions.json'),
      [
        'support-apply-update', '-PlanFile', 'C:\\plan.json', '-ProjectRoot', 'C:\\workspace',
        '-DecisionsFile', 'C:\\decisions.json',
      ]
    );
    assert.deepStrictEqual(
      buildSupportDistributionCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        outputCf: 'C:\\dist.cf',
        outputCfu: 'C:\\dist.cfu',
        previousCf: 'C:\\prev.cf',
        overwrite: true,
      }),
      [
        'support-create-distribution', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-OutputCf', 'C:\\dist.cf', '-OutputCfu', 'C:\\dist.cfu', '-PreviousCf', 'C:\\prev.cf',
        '-Overwrite',
      ]
    );
    assert.deepStrictEqual(
      buildSupportDistributionCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        outputCf: 'C:\\dist.cf',
      }),
      [
        'support-create-distribution', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-OutputCf', 'C:\\dist.cf',
      ]
    );
    assert.deepStrictEqual(
      buildSupportPrepareUpdateCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        updateFile: 'C:\\vendor.cfu',
        planFile: 'C:\\plan.json',
        workDir: 'C:\\work',
        v8Path: 'C:\\1cv8.exe',
      }),
      [
        'support-prepare-update', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-UpdateFile', 'C:\\vendor.cfu', '-PlanFile', 'C:\\plan.json',
        '-WorkDir', 'C:\\work', '-V8Path', 'C:\\1cv8.exe',
      ]
    );
    assert.deepStrictEqual(
      buildSupportApplyCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        planFile: 'C:\\plan.json',
      }),
      ['support-apply-update', '-PlanFile', 'C:\\plan.json', '-ProjectRoot', 'C:\\workspace']
    );
    assert.deepStrictEqual(
      buildSupportDistributionCliArgs({
        workspaceFolder,
        outputChannel: {} as never,
        configRoot: 'C:\\cfg',
        outputCf: 'C:\\dist.cf',
        v8Path: 'C:\\1cv8.exe',
      }),
      [
        'support-create-distribution', '-ConfigRoot', 'C:\\cfg', '-ProjectRoot', 'C:\\workspace',
        '-OutputCf', 'C:\\dist.cf', '-V8Path', 'C:\\1cv8.exe',
      ]
    );
  });
});
