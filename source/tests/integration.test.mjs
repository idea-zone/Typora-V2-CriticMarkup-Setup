import assert from 'node:assert/strict';
import test from 'node:test';
import { indexDocument } from '../src/extension/views/review-index.js';
import { applyEdits, cleanTextAll, projectAccepted, resolveTokenEdit } from '../src/extension/views/resolution.js';
import { planBulkAccept, sameMarkdown, createSnapshotRecord, BULK_RECOVERY_KEY, BULK_SNAPSHOT_LIMIT } from '../src/extension/views/transaction.js';
import { buildThreadMarkupWithReply, validateThreadAppend } from '../src/extension/views/thread.js';
import { tokensFromItems } from '../src/extension/views/tokens.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { panelRequest, prefix } from '../src/extension/views/requests.js';
import { activate as activateBroker } from '../src/extension/background.js';
import { COMMAND_ACTION_KEY, commandActionRecord } from '../src/extension/views/commands.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readSource = name => readFileSync(join(root, 'src/extension', name), 'utf8');

const snapshotOf = source => ({ documentSession: 1, revision: 1, blocks: [{ blockId: 'p', kind: 'paragraph', source }] });

// Use the production conversion so integration covers the real token shapes
// (outer shells, handled flags), not a local look-alike.
const tokensFor = (source, index) => tokensFromItems(source, index.items);

test('end-to-end: index -> clean text -> accepted view agree for a mixed document', () => {
  const source = '前言 {++新增++} {--删除--} {~~旧~>新~~} {==高亮==} {==锚==}{>>评论<<} 结尾';
  const index = indexDocument(snapshotOf(source));
  const tokens = tokensFor(source, index);
  const clean = cleanTextAll(source, tokens);
  const view = projectAccepted(source, tokens);
  // Clean text: additions/highlight kept, deletion removed, comments dropped, anchor text kept.
  assert.equal(clean, '前言 新增  新 高亮 锚 结尾');
  assert.equal(view.stats.deletions, 1);
  assert.equal(view.stats.comments, 1);
  // Source untouched.
  assert.equal(source.slice(0, 2), '前言');
});

test('end-to-end: bulk accept plan is a valid single-document transaction', () => {
  const source = '{++A++} {--B--} {~~旧~>新~~} {==锚==}';
  const index = indexDocument(snapshotOf(source));
  const tokens = tokensFor(source, index);
  const plan = planBulkAccept(source, tokens);
  assert.equal(plan.original, source);
  assert.equal(plan.count, 3);
  assert.equal(plan.intended, 'A  新 {==锚==}');
  assert.equal(sameMarkdown(applyEdits(source, plan.edits), plan.intended), true);
});

test('end-to-end: reply upgrade keeps index grouping consistent', () => {
  const base = '{==锚==}{>>审阅人|NOTE: 首条<<}';
  const reply = buildThreadMarkupWithReply(base, '审阅人', '回复一', { now: new Date('2026-11-24T00:00:00Z'), id: 'rc-a1b2c3' });
  assert.ok(validateThreadAppend(base, reply, '回复一').ok);
  // The upgraded thread still indexes as one comment card with two messages.
  const index = indexDocument(snapshotOf(reply));
  const commentItems = index.items.filter(i => i.kind === 'comment');
  assert.equal(commentItems.length, 1);
  assert.equal(commentItems[0].comments.length, 2);
});

test('end-to-end: Clean Text drops handled revisions and bulk accept skips them', () => {
  const source = '甲 ~~{++已处理++}~~ ==锚==[^note] 乙';
  const index = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [
      { blockId: 'p', kind: 'paragraph', source },
      { blockId: 'd', kind: 'paragraph', source: '[^note]: 可补充来源' },
    ],
  });
  const tokens = tokensFor(source, index);
  // The handled marker is flagged so its `~~` wrapper is consumed.
  assert.equal(tokens.find(t => t.type === 'addition').reviewWrapped, true);
  // The footnote comment is read-only, so no comment token exists for it.
  assert.equal(tokens.some(t => t.type === 'comment'), false);
  const expected = '甲  ==锚==[^note] 乙';
  assert.equal(cleanTextAll(source, tokens), expected);
  assert.equal(projectAccepted(source, tokens).cleanText, expected);
  assert.equal(planBulkAccept(source, tokens).intended, source);
});

test('end-to-end: single token resolution round-trips through applyEdits', () => {
  const source = '前 {++新增++} 后';
  const [token] = tokensFor(source, indexDocument(snapshotOf(source)));
  assert.equal(applyEdits(source, [resolveTokenEdit(token, 'accept')]), '前 新增 后');
  assert.equal(applyEdits(source, [resolveTokenEdit(token, 'reject')]), '前  后');
  assert.equal(applyEdits(source, [resolveTokenEdit(token, 'reject', 'mark')]), '前 ~~{++新增++}~~ 后');
});

test('Broker allows one bulk write across windows until its owner completes', async t => {
  const store = new Map();
  const dispatched = [];
  const subscriptions = [];
  let connect;
  let tick;
  let afterSet;
  let ignoreRemoval;
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; });
  const previousTypora = globalThis.typora;
  globalThis.typora = {
    runtime: {
      onConnect(handler) { connect = handler; return { dispose() {} }; },
      async windows() { return ['a', 'b']; },
    },
    storage: {
      async keys() { return [...store.keys()]; },
      async get(key) { return store.get(key); },
      async set(key, value) { store.set(key, value); afterSet?.(key, value); },
      async remove(key) { if (key !== ignoreRemoval) store.delete(key); },
    },
  };
  const disconnectWindow = new Map();
  function addWindow(remote) {
    let receive;
    connect({
      remote,
      onDisconnect(handler) { disconnectWindow.set(remote, handler); },
      onMessage(handler) { receive = handler; },
      async postMessage({ type, key, req }) {
        if (type === 'inspect') receive({ type: 'vote', key, match: req.first === remote });
        if (type === 'perform') {
          dispatched.push([remote, key]);
          if (key === prefix + 'uncertain-delivery') throw new Error('Transport lost the acknowledgement');
        }
      },
    });
    return receive;
  }
  async function request(key, first, operation = { action: 'bulk-accept' }) {
    store.set(key, { first, ...operation, phase: 'request', expires: Date.now() + 12000 });
    await tick();
  }
  async function submit(key) {
    assert.equal(store.get(key).phase, 'offer');
    store.set(key, { ...store.get(key), phase: 'confirmed' });
    await tick();
  }
  async function confirm(key, first) {
    await request(key, first);
    await tick();
    await submit(key);
  }
  try {
    const snapshotId = 'criticmarkup-bulk-restart';
    const snapshot = createSnapshotRecord({ snapshotId, documentRef: '/PRIVATE/document', original: 'PRIVATE before', intended: 'PRIVATE after' });
    store.set(snapshotId, { ...snapshot, status: 'recovery-required', lastErrorCode: 'recovery' });
    activateBroker({ subscriptions });
    await tick();
    assert.deepEqual(store.get(BULK_RECOVERY_KEY), {
      recovery: [{ snapshotId, createdAt: snapshot.createdAt }], cleanupPending: 0,
    });
    const fromA = addWindow('a');
    const fromB = addWindow('b');
    const first = prefix + 'a';
    const second = prefix + 'b';
    const third = prefix + 'c';
    await confirm(first, 'a');
    assert.equal(store.get(first).phase, 'running');
    const recovery = { action: 'bulk-recovery', snapshotId, createdAt: snapshot.createdAt };
    const manage = async (key, decision, fields = {}) => {
      await request(prefix + key, null, { ...recovery, decision, ...fields });
      return store.get(prefix + key).code;
    };
    assert.equal(await manage('busy-recovery', 'remove'), 'busy');
    assert.equal(store.get(snapshotId).status, 'recovery-required');
    store.set(first, { ...store.get(first), phase: 'confirmed' });
    await tick();
    assert.deepEqual(dispatched, [['a', first]]);
    store.delete(first);
    fromB({ type: 'complete', key: first, code: 'done' });
    await confirm(second, 'b');
    assert.equal(store.get(second).code, 'busy');
    assert.deepEqual(dispatched, [['a', first]]);
    fromA({ type: 'complete', key: first, code: 'done' });
    await confirm(third, 'b');
    assert.deepEqual(dispatched, [['a', first], ['b', third]]);
    fromB({ type: 'complete', key: third, code: 'done' });

    assert.equal(await manage('stale-recovery', 'remove', { createdAt: '2025-01-01T00:00:00.000Z' }), 'stale');
    assert.equal(await manage('retain-recovery', 'retain'), 'snapshot-retained');
    assert.deepEqual(store.get(snapshotId), { ...snapshot, status: 'retained', lastErrorCode: 'recovery' });
    await tick();
    assert.deepEqual(store.get(BULK_RECOVERY_KEY).recovery, [{ snapshotId, createdAt: snapshot.createdAt, retained: true }]);
    ignoreRemoval = snapshotId;
    assert.equal(await manage('unconfirmed-removal', 'remove'), 'snapshot-failed');
    assert.equal(store.get(snapshotId).status, 'retained');
    ignoreRemoval = undefined;
    assert.equal(await manage('remove-recovery', 'remove'), 'snapshot-removed');
    assert.equal(store.has(snapshotId), false);
    assert.equal(await manage('already-removed', 'remove'), 'stale');

    const beforeOffer = prefix + 'reconnected-voter';
    await request(beforeOffer, 'a');
    addWindow('b');
    await tick();
    assert.equal(store.get(beforeOffer).code, 'window');

    const beforeDispatch = prefix + 'reconnected-owner';
    await request(beforeDispatch, 'a');
    await tick();
    addWindow('a');
    await submit(beforeDispatch);
    assert.equal(store.get(beforeDispatch).code, 'window');

    const duringDispatch = prefix + 'reconnected-peer-while-persisting';
    afterSet = (key, value) => {
      if (key === duringDispatch && value.phase === 'running') addWindow('b');
    };
    await confirm(duringDispatch, 'a');
    assert.equal(store.get(duringDispatch).code, 'window');
    assert.deepEqual(dispatched, [['a', first], ['b', third]]);

    const capped = prefix + 'at-capacity';
    await request(capped, 'a');
    await tick();
    const existingBackups = Array.from({ length: BULK_SNAPSHOT_LIMIT }, (_, index) => {
      const id = `criticmarkup-bulk-capacity-${index}`;
      return [id, { ...snapshot, snapshotId: id, status: index ? 'retained' : 'prepared' }];
    });
    for (const [key, record] of existingBackups) store.set(key, record);
    // The stored summary has not seen these keys yet.
    assert.deepEqual(store.get(BULK_RECOVERY_KEY).recovery, []);
    await submit(capped);
    assert.equal(store.get(capped).code, 'snapshot-limit');
    assert.deepEqual(dispatched, [['a', first], ['b', third]]);
    assert.deepEqual(existingBackups.map(([key]) => [key, store.get(key)]), existingBackups);
    assert.equal(await manage('remove-prepared', 'remove', { snapshotId: existingBackups[0][0] }), 'snapshot-removed');

    const finishFromA = addWindow('a');
    const fresh = prefix + 'fresh-vote';
    await confirm(fresh, 'a');
    assert.deepEqual(dispatched, [['a', first], ['b', third], ['a', fresh]]);

    disconnectWindow.get('b')();
    await tick();
    assert.equal(store.get(fresh).phase, 'result');
    assert.equal(store.get(fresh).code, 'window');
    assert.equal(await manage('peer-disconnected-recovery', 'remove'), 'busy');
    finishFromA({ type: 'complete', key: fresh, code: 'recovery' });

    const uncertain = prefix + 'uncertain-delivery';
    await confirm(uncertain, 'a');
    assert.equal(store.get(uncertain).code, 'failed');
    assert.equal(await manage('uncertain-delivery-recovery', 'remove'), 'busy');
    assert.deepEqual(dispatched.filter(([, key]) => key === uncertain), [['a', uncertain]]);
    finishFromA({ type: 'complete', key: uncertain, code: 'stale' });
    assert.equal(await manage('completed-delivery-recovery', 'remove'), 'stale');

    const sendFromA = addWindow('a');
    const firstRefresh = commandActionRecord('refresh-review-panel', { first: 'a', hash: 'a-hash' });
    const refresh = commandActionRecord('refresh-review-panel', { first: 'a', hash: 'a-hash' });
    const other = commandActionRecord('refresh-review-panel', { first: 'b', hash: 'b-hash' });
    sendFromA({ type: 'command', record: firstRefresh });
    sendFromA({ type: 'command', record: refresh });
    const sendFromB = addWindow('b');
    sendFromB({ type: 'command', record: other });
    await tick();
    assert.deepEqual(store.get(COMMAND_ACTION_KEY), [firstRefresh, refresh, other]);
    for (const record of [firstRefresh, refresh]) {
      const key = prefix + record.token;
      const operation = { action: 'command-owner', hash: record.hash, token: record.token };
      await request(key, 'a', operation);
      await tick();
      await submit(key);
      assert.deepEqual(dispatched.at(-1), ['a', key]);
      await request(prefix + `replay-${record.token}`, 'a', operation);
      assert.equal(store.get(prefix + `replay-${record.token}`).code, 'stale');
    }
    assert.deepEqual(store.get(COMMAND_ACTION_KEY), [other]);
    addWindow('b');
    await tick();
    assert.deepEqual(store.get(COMMAND_ACTION_KEY), []);

    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const expiring = commandActionRecord('refresh-review-panel', { first: 'a', hash: 'a-hash', now });
    sendFromA({ type: 'command', record: expiring });
    await tick();
    assert.deepEqual(store.get(COMMAND_ACTION_KEY), [expiring]);
    now = expiring.expires;
    await tick();
    assert.deepEqual(store.get(COMMAND_ACTION_KEY), []);
  } finally {
    for (const subscription of subscriptions) subscription.dispose();
    if (previousTypora === undefined) delete globalThis.typora;
    else globalThis.typora = previousTypora;
  }
});

test('mailbox rechecks the card snapshot before confirming but can read its own write result', async () => {
  for (const changedBeforeOffer of [true, false]) {
    let valid = true;
    let state;
    const phases = [];
    const view = {
      postMessage: async () => {},
      storage: {
        async set(_, value) {
          phases.push(value.phase);
          if (value.phase === 'request') {
            state = { ...value, phase: 'offer' };
            if (changedBeforeOffer) valid = false;
          } else {
            valid = false; // a successful write causes the document to update
            state = { ...value, phase: 'result', code: 'done' };
          }
        },
        async get() { return state; },
        async remove() { state = undefined; },
      },
    };
    const result = await panelRequest(view, 'p', { action: 'thread-replace' }, () => true, undefined, () => valid);
    assert.equal(result, changedBeforeOffer ? 'stale' : 'done');
    assert.deepEqual(phases, changedBeforeOffer ? ['request'] : ['request', 'confirmed']);
    assert.equal(state, undefined);
  }
});

test('mailbox contract: page, background and main agree on phases and message types', () => {
  // The page drives a request through these phases; the Broker and the owning
  // Main Worker must recognise the same ones, otherwise a write deadlocks.
  assert.equal(prefix, 'review-op-');
  const page = readSource('views/requests.js');
  const broker = readSource('background.js');
  const main = readSource('main.js');

  for (const phase of ['request', 'offer', 'confirmed', 'running', 'result']) {
    assert.match(page, new RegExp(`'${phase}'|phase: '${phase}'`), 'page must know phase ' + phase);
  }
  // Background relays the interaction phases the page answers.
  for (const phase of ['input', 'select', 'replace']) {
    assert.match(page, new RegExp(`'${phase}'`), 'page must answer phase ' + phase);
    assert.match(broker, new RegExp(`'${phase}'`), 'broker must relay phase ' + phase);
  }
  // Broker -> Main message types (handshake reply + work commands).
  for (const type of ['ready', 'inspect', 'perform']) {
    assert.match(broker, new RegExp(`type: '${type}'`), 'broker must send ' + type);
  }
  // Main -> Broker message types.
  for (const type of ['hello', 'vote', 'complete']) {
    assert.match(main, new RegExp(`type: '${type}'`), 'main must send ' + type);
  }
  // Interaction phases are sent via interact('<phase>', ...).
  for (const phase of ['input', 'select', 'replace']) {
    assert.match(main, new RegExp(`interact\\('${phase}'`), 'main must send phase ' + phase);
  }
  // Handshake: Main greets, Broker answers ready, Main awaits that reply.
  assert.match(broker, /type === 'hello'/);
  assert.match(main, /type === 'ready'/);
  // Broker only dispatches to a unique owner.
  assert.match(broker, /uniqueOwner\(/);
});
