import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMAND_CATALOG,
  FORBIDDEN_COMMANDS,
  assertNoForbiddenCommands,
  clipboardResult,
  enabledCommands,
  prepareClipboardPayload,
  COMMAND_ACTION_KEY,
  commandActionRecord,
  newActionToken,
  commandPermitted,
  decideCommandAction,
  isPageDispatchable,
  PAGE_DISPATCHABLE,
  CAPABILITY_KEY,
  capabilityRecord,
  clipboardEnabled,
  gateAvailable,
  operationEnabled,
  CAPABILITY_GATES,
  defaultCapabilities,
  resolveCapabilities,
} from '../src/extension/views/commands.js';

test('catalog has 12 functional commands and excludes the removed preview command', () => {
  assert.equal(COMMAND_CATALOG.length, 12);
  const ids = COMMAND_CATALOG.map(c => c.id);
  assert.equal(new Set(ids).size, 12);
  assert.equal(ids.includes('toggle-accepted-view'), false);
  for (const forbidden of FORBIDDEN_COMMANDS) {
    assert.equal(ids.includes(forbidden), false);
  }
});

test('enabledCommands withholds ungated capabilities and the clipboard when blocked', () => {
  const none = enabledCommands({});
  assert.deepEqual(none, ['refresh-review-panel']);
  const withWrite = enabledCommands({ 'G-WRITE': 'available' });
  assert.ok(withWrite.includes('mark-addition'));
  assert.equal(withWrite.includes('accept-all-changes'), false);
  assert.equal(withWrite.includes('copy-clean-text'), false);
});

test('enabledCommands stays consistent with commandPermitted (no drift)', () => {
  const cases = [
    {},
    { 'G-WRITE': 'available' },
    { 'G-WRITE': 'available', 'G-BULK': 'available' },
    { 'G-WRITE': true, 'G-BULK': true, 'G-CLIP': true, 'G-FIELD': true },
  ];
  for (const capabilities of cases) {
    // Both helpers must agree on which commands are openable, otherwise the
    // registration gate and the invocation gate could diverge.
    const fromCatalog = COMMAND_CATALOG
      .filter(c => commandPermitted(c.id, capabilities))
      .map(c => c.id);
    assert.deepEqual(enabledCommands(capabilities), fromCatalog);
  }
});

test('unblocking G-BULK and G-CLIP adds their commands', () => {
  const ids = enabledCommands({ 'G-WRITE': true, 'G-BULK': true, 'G-CLIP': true, 'G-FIELD': true });
  assert.ok(ids.includes('accept-all-changes'));
  assert.ok(ids.includes('copy-clean-text'));
  assert.ok(ids.includes('toggle-review-panel'));
  assert.equal(ids.length, 12);
});

test('assertNoForbiddenCommands rejects forbidden registrations', () => {
  assert.equal(assertNoForbiddenCommands(['mark-addition', 'refresh-review-panel']), true);
  assert.throws(() => assertNoForbiddenCommands(['reject-all-changes']), /forbidden/);
});

test('clipboard payload and result never fabricate success', () => {
  assert.deepEqual(prepareClipboardPayload('干净文本'), { ok: true, text: '干净文本' });
  assert.equal(prepareClipboardPayload(undefined).ok, false);
  assert.equal(clipboardResult({ available: false, wrote: false }), 'unsupported');
  assert.equal(clipboardResult({ available: true, wrote: false }), 'failed');
  assert.equal(clipboardResult({ available: true, wrote: true }), 'done');
});

test('command action record drives a one-shot page action with expiry and dedupe', () => {
  const rec = commandActionRecord('refresh-review-panel', { token: 't1', now: 1000, ttlMs: 5000 });
  assert.equal(rec.action, 'refresh-review-panel');
  assert.equal(rec.expires, 6000);
  assert.equal(COMMAND_ACTION_KEY, 'review-command-action');
  // fires once, not again with same token
  assert.deepEqual(decideCommandAction(rec, null, 2000), { fire: true, action: 'refresh-review-panel', token: 't1' });
  assert.deepEqual(decideCommandAction(rec, 't1', 2000), { fire: false });
  // expired does not fire
  assert.deepEqual(decideCommandAction(rec, null, 7000), { fire: false });
  // malformed does not fire
  assert.deepEqual(decideCommandAction(null, null), { fire: false });
  assert.deepEqual(decideCommandAction({ action: 1 }, null), { fire: false });
});

test('toggle-review-panel is not page-dispatchable (no verified host API)', () => {
  assert.equal(isPageDispatchable('toggle-review-panel'), false);
  assert.equal(PAGE_DISPATCHABLE.has('toggle-review-panel'), false);
  // All other catalog commands remain dispatchable.
  for (const command of COMMAND_CATALOG) {
    if (command.id === 'toggle-review-panel') continue;
    assert.equal(isPageDispatchable(command.id), true, command.id + ' should dispatch');
  }
});

test('clipboard stays disabled unless G-CLIP is explicitly available', () => {
  assert.equal(CAPABILITY_KEY, 'review-capabilities');
  // Unknown/blocked/missing gates must not enable the control.
  assert.equal(clipboardEnabled(undefined), false);
  assert.equal(clipboardEnabled({}), false);
  assert.equal(clipboardEnabled({ 'G-CLIP': 'unknown' }), false);
  assert.equal(clipboardEnabled({ 'G-CLIP': 'blocked' }), false);
  // Only an explicit availability opens it.
  assert.equal(clipboardEnabled({ 'G-CLIP': 'available' }), true);
  assert.equal(clipboardEnabled({ 'G-CLIP': true }), true);
  // Published record carries the capability map.
  const rec = capabilityRecord({ 'G-CLIP': 'available' }, 123);
  assert.equal(rec.publishedAt, 123);
  assert.equal(clipboardEnabled(rec.capabilities), true);
});

test('operationEnabled gates write and bulk panel actions', () => {
  assert.equal(gateAvailable({ 'G-WRITE': 'available' }, 'G-WRITE'), true);
  assert.equal(gateAvailable({ 'G-WRITE': 'blocked' }, 'G-WRITE'), false);
  // Write-class card ops need G-WRITE.
  for (const op of ['change-accept', 'change-reject', 'comment-delete',
    'comment-edit', 'comment-reply']) {
    assert.equal(operationEnabled(op, {}), false, op);
    assert.equal(operationEnabled(op, { 'G-WRITE': 'available' }), true, op);
  }
  // Bulk needs G-BULK, not G-WRITE.
  assert.equal(operationEnabled('accept-all', { 'G-WRITE': 'available' }), false);
  assert.equal(operationEnabled('accept-all', { 'G-BULK': 'available' }), true);
  // Read-only ops are always allowed.
  assert.equal(operationEnabled('refresh-review-panel', {}), true);
});

test('capability gates stay closed until an explicit probe opens them', () => {
  assert.deepEqual(CAPABILITY_GATES, ['G-WRITE', 'G-BULK', 'G-CLIP', 'G-FIELD']);
  // Defaults are all closed.
  const defaults = defaultCapabilities();
  for (const gate of CAPABILITY_GATES) assert.equal(defaults[gate], 'unknown', gate);
  assert.equal(Object.isFrozen(defaults), true);
  // Only the string 'available' opens a gate.
  const open = resolveCapabilities({ 'G-WRITE': 'available', 'G-BULK': 'blocked' });
  assert.equal(open['G-WRITE'], 'available');
  assert.equal(open['G-BULK'], 'unknown');
  assert.equal(open['G-CLIP'], 'unknown');
  // Booleans, unknown strings and typo'd gate names never open anything.
  const bad = resolveCapabilities({ 'G-WRITE': true, 'G-CLIP': 'maybe', 'G-TYPO': 'available' });
  assert.equal(bad['G-WRITE'], 'unknown');
  assert.equal(bad['G-CLIP'], 'unknown');
  assert.equal(Object.hasOwn(bad, 'G-TYPO'), false);
  assert.equal(Object.isFrozen(bad), true);
});

test('command action tokens stay unique so a fast repeat is not de-duplicated', () => {
  // Same-millisecond invocations must produce different tokens.
  const a = commandActionRecord('refresh-review-panel', { now: 1000 });
  const b = commandActionRecord('refresh-review-panel', { now: 1000 });
  assert.notEqual(a.token, b.token);
  // Bulk uniqueness across many calls.
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const token = newActionToken();
    assert.equal(seen.has(token), false, 'duplicate token ' + token);
    seen.add(token);
  }
  // Tokens fall back to a time+random form when crypto.randomUUID is absent.
  assert.ok(newActionToken().length > 8);
});
