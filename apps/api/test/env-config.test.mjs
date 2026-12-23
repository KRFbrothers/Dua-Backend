import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasEnvKey,
  isStrictOff,
  isStrictOn,
  isBoolOff,
  isBoolOn,
  isKillSwitchOn,
  parseModelId,
} from '../src/core/env-config.mjs';

test('hasEnvKey accepts non-empty trimmed strings only', () => {
  assert.equal(hasEnvKey('abc'), true);
  assert.equal(hasEnvKey('  key  '), true);
  assert.equal(hasEnvKey(''), false);
  assert.equal(hasEnvKey('   '), false);
  assert.equal(hasEnvKey(undefined), false);
  assert.equal(hasEnvKey(null), false);
  assert.equal(hasEnvKey(123), false);
});

test('isStrictOff and isStrictOn match exact trimmed 0 and 1 only', () => {
  assert.equal(isStrictOff('0'), true);
  assert.equal(isStrictOff(' 0 '), true);
  assert.equal(isStrictOff('false'), false);
  assert.equal(isStrictOff(''), false);
  assert.equal(isStrictOff(undefined), false);

  assert.equal(isStrictOn('1'), true);
  assert.equal(isStrictOn(' 1 '), true);
  assert.equal(isStrictOn('true'), false);
  assert.equal(isStrictOn('yes'), false);
  assert.equal(isStrictOn('on'), false);
  assert.equal(isStrictOn(''), false);
});

test('isBoolOff and isBoolOn match 0/false and 1/true case-insensitively', () => {
  for (const val of ['0', ' 0 ', 'false', 'FALSE', ' False ']) {
    assert.equal(isBoolOff(val), true, `isBoolOff(${JSON.stringify(val)})`);
  }
  for (const val of ['1', 'true', 'no', 'off', '', undefined, null]) {
    assert.equal(isBoolOff(val), false, `isBoolOff(${JSON.stringify(val)})`);
  }

  for (const val of ['1', ' 1 ', 'true', 'TRUE', ' True ']) {
    assert.equal(isBoolOn(val), true, `isBoolOn(${JSON.stringify(val)})`);
  }
  for (const val of ['0', 'false', 'yes', 'on', '', undefined, null]) {
    assert.equal(isBoolOn(val), false, `isBoolOn(${JSON.stringify(val)})`);
  }
});

test('isKillSwitchOn matches the 4-value truthy set from KILL_SWITCHES.md', () => {
  for (const val of ['1', 'true', 'yes', 'on', ' TRUE ', ' Yes ', 'ON']) {
    assert.equal(isKillSwitchOn(val), true, `isKillSwitchOn(${JSON.stringify(val)})`);
  }
  for (const val of ['', '0', 'false', 'no', 'off', 'enabled', undefined, null]) {
    assert.equal(isKillSwitchOn(val), false, `isKillSwitchOn(${JSON.stringify(val)})`);
  }
});

test('parseModelId validates characters, trims, respects allowSlash, and blocks secret prefixes', () => {
  assert.equal(parseModelId('  custom-model-v1  ', 'fallback'), 'custom-model-v1');
  assert.equal(parseModelId('models/custom-model:latest', 'fallback'), 'models/custom-model:latest');
  assert.equal(parseModelId('models/custom-model', 'fallback', { allowSlash: false }), 'fallback');
  assert.equal(parseModelId('custom-model:v1', 'fallback', { allowSlash: false }), 'custom-model:v1');

  assert.equal(parseModelId('', 'fallback'), 'fallback');
  assert.equal(parseModelId(undefined, 'fallback'), 'fallback');
  assert.equal(parseModelId(null, 'fallback'), 'fallback');
  assert.equal(parseModelId('bad model with space', 'fallback'), 'fallback');
  assert.equal(parseModelId('-leading-dash', 'fallback'), 'fallback');
  assert.equal(parseModelId('a'.repeat(121), 'fallback'), 'fallback');
  assert.equal(parseModelId('a'.repeat(120), 'fallback'), 'a'.repeat(120));
  assert.equal(parseModelId('invalid!'), null);

  for (const secret of ['sk-test', 'AIzaTest', 'xai-test', 'sb_secret_test', 'sb_publishable_test']) {
    assert.equal(parseModelId(secret, 'fallback'), 'fallback', `blocks ${secret}`);
    assert.equal(parseModelId(secret, null), null, `blocks ${secret} with null fallback`);
    assert.equal(parseModelId(secret, 'fallback', { allowSlash: false }), 'fallback', `blocks ${secret} (no slash)`);
  }
});
