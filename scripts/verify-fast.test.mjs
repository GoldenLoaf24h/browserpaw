import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeChangedPath, selectFastChecks } from './verify-fast.mjs';

test('normalizeChangedPath normalizes Windows separators and prefixes', () => {
  assert.equal(normalizeChangedPath('.\\packages\\shared\\src\\index.ts'), 'packages/shared/src/index.ts');
});

test('selectFastChecks maps changed files to affected modules without claiming full gate', () => {
  const docsPlan = selectFastChecks(['docs/development/ULTIMATE-CONTRACTS.md']);
  assert.deepEqual(docsPlan.scopes, ['docs']);
  assert.deepEqual(
    docsPlan.checks.map((check) => check.id),
    ['docs-validate', 'skills-sync-check'],
  );

  const sharedPlan = selectFastChecks(['packages/shared/src/search-core.ts']);
  assert.deepEqual(sharedPlan.scopes, ['shared']);
  assert.equal(
    sharedPlan.checks.some((check) => check.id === 'shared-tests'),
    true,
  );
  assert.equal(
    sharedPlan.checks.some((check) => check.id === 'native-typecheck'),
    true,
  );
  assert.equal(
    sharedPlan.checks.some((check) => check.id === 'extension-typecheck'),
    true,
  );

  const targetedNative = selectFastChecks(['app/native-server/src/management-service.test.ts']);
  assert.deepEqual(targetedNative.scopes, ['native']);
  const nativeCheck = targetedNative.checks.find((check) => check.id === 'native-tests');
  assert.equal(nativeCheck.args.includes('--runInBand'), false);
  assert.equal(nativeCheck.args.includes('src/management-service.test.ts'), true);
});

test('selectFastChecks rejects unknown explicit scope', () => {
  assert.throws(() => selectFastChecks([], ['unknown-scope']), /Unknown scope/);
});
