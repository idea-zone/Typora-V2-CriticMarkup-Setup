import assert from 'node:assert/strict';
import test from 'node:test';
import { runBulkTransaction, planBulkAccept, scanBulkSnapshots } from '../src/extension/views/transaction.js';
import { bulkAccept, bulkAcceptFlow, inspect, perform } from '../src/extension/main.js';
import { snapshotDigest } from '../src/extension/views/snapshot.js';

function makePorts(initial, { failWrite = false, truncate = false, switchDoc = false } = {}) {
  const store = new Map();
  const state = { text: initial, ref: 'docA', writes: [] };
  const storage = {
    async set(k, v) { store.set(k, JSON.parse(JSON.stringify(v))); },
    async get(k) { return store.get(k) ?? null; },
    async remove(k) { store.delete(k); },
  };
  let writeCount = 0;
  const editor = {
    async replaceDocument(next) {
      writeCount += 1;
      state.writes.push(next);
      if (failWrite) throw new Error('boom');
      // Only the first (forward) write truncates; the rollback write is exact.
      state.text = (truncate && writeCount === 1) ? next.slice(0, Math.max(0, next.length - 5)) : next;
    },
  };
  const document = {
    identity() { return switchDoc ? 'docB' : state.ref; },
    async read() { return state.text; },
  };
  return { ports: { storage, editor, document }, state, store };
}

function planFor(source, tokens) {
  return planBulkAccept(source, tokens);
}

const src = '{++新++} {--旧--}';
const tokens = [
  { type: 'addition', from: 0, to: 7, raw: '{++新++}', text: '新' },
  { type: 'deletion', from: 8, to: 15, raw: '{--旧--}', oldText: '旧' },
];

test('a fifth snapshot rejected by storage leaves four existing backups and the document intact', async () => {
  const { ports, state, store } = makePorts(src);
  const plan = planFor(src, tokens);
  const priorIds = ['prior-1', 'prior-2', 'prior-3', 'prior-4'];
  const existing = priorIds.map(snapshotId => ({
    protocol: 1, snapshotId, documentRef: 'older-document',
    original: plan.original, intended: plan.intended,
    createdAt: '2026-01-01T00:00:00.000Z', status: 'retained', lastErrorCode: null,
  }));
  for (const record of existing) await ports.storage.set(record.snapshotId, record);

  const attempted = [];
  const removed = [];
  const storage = ports.storage;
  ports.storage = {
    ...storage,
    async set(key) {
      attempted.push(key);
      throw new Error('Storage rejected the fifth snapshot');
    },
    async remove(key) {
      removed.push(key);
      if (!store.has(key)) throw new Error('Snapshot key does not exist');
      await storage.remove(key);
    },
  };
  const snapshotId = 'fifth';
  const result = await runBulkTransaction(ports, plan, { snapshotId, documentRef: 'docA' });
  assert.deepEqual(result, { status: 'failed', code: 'backup' });
  assert.deepEqual(attempted, [snapshotId]);
  assert.deepEqual(removed, [snapshotId]);
  assert.deepEqual([...store.values()], existing);
  assert.deepEqual(state.writes, []);
  assert.equal(state.text, src);
});

test('bulk transaction commits on matching write and cleans up snapshot', async () => {
  const { ports, state, store } = makePorts(src);
  const plan = planFor(src, tokens);
  const result = await runBulkTransaction(ports, plan, { snapshotId: 's1', documentRef: 'docA' });
  assert.equal(result.status, 'committed');
  assert.equal(state.text, plan.intended);
  assert.equal(store.has('s1'), false, 'snapshot cleaned up on commit');
});

test('restart scan reports unresolved IDs and retries only verified terminal snapshots', async () => {
  for (const truncate of [false, true]) {
    const { ports, state, store } = makePorts(src, { truncate });
    const storage = ports.storage;
    const snapshotId = 'criticmarkup-bulk-verified';
    const plan = planFor(src, tokens);
    let permitRemoval = false;
    ports.storage = { ...storage, async remove(key) {
      if (permitRemoval) await storage.remove(key);
    } };
    const result = await runBulkTransaction(ports, plan, { snapshotId, documentRef: 'docA' });
    assert.equal(result.code, truncate ? 'verify' : 'done');
    assert.equal(result.cleanupPending, true);
    assert.equal(state.text, truncate ? src : plan.intended);
    const terminal = store.get(snapshotId);
    assert.equal(terminal.status, truncate ? 'restored' : 'committed');
    for (const [name, status] of [['recovery', 'recovery-required'], ['interrupted', 'writing'], ['prepared', 'prepared']]) {
      const key = `criticmarkup-bulk-${name}`;
      store.set(key, { ...terminal, snapshotId: key, status, documentRef: '/PRIVATE/path', original: 'PRIVATE CONTENT' });
    }
    store.set('criticmarkup-bulk-invalid', terminal);
    const discovery = await scanBulkSnapshots(ports.storage, [...store.keys()]);
    assert.equal(discovery.cleanupPending, 1);
    assert.deepEqual(discovery.recovery.map(entry => entry.snapshotId),
      ['criticmarkup-bulk-recovery', 'criticmarkup-bulk-interrupted', 'criticmarkup-bulk-prepared']);
    assert.doesNotMatch(JSON.stringify(discovery), /PRIVATE|original|intended|documentRef/u);
    permitRemoval = true;
    const retried = await scanBulkSnapshots(ports.storage, [...store.keys()]);
    assert.deepEqual(retried, { recovery: discovery.recovery, cleanupPending: 0 });
    assert.equal(store.has(snapshotId), false);
    assert.equal(store.size, 4);
    assert.equal(state.writes.length, truncate ? 2 : 1);
  }
});

test('bulk transaction is a no-op when there is nothing to accept', async () => {
  const { ports, state } = makePorts('plain');
  const result = await runBulkTransaction(ports, planFor('plain', []), { snapshotId: 's2', documentRef: 'docA' });
  assert.equal(result.status, 'committed');
  assert.equal(result.noop, true);
  assert.equal(state.writes.length, 0);
});

test('truncated write triggers rollback to original and reports verify failure', async () => {
  const { ports, state } = makePorts(src, { truncate: true });
  const plan = planFor(src, tokens);
  const result = await runBulkTransaction(ports, plan, { snapshotId: 's3', documentRef: 'docA' });
  // Rolled back to original, so the document ends equal to the original.
  assert.equal(state.text, src);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'verify');
});

test('backup exceptions and altered snapshot fields prevent every document write', async () => {
  const plan = planFor(src, tokens);
  const faults = [
    { name: 'prepared set throws', set: async () => { throw new Error('set failed'); } },
    { name: 'writing set throws', set: async (key, record, storage) => {
      if (record.status === 'writing') throw new Error('set failed');
      await storage.set(key, record);
    } },
    { name: 'get throws', get: async () => { throw new Error('get failed'); } },
    { name: 'missing record', get: async () => null },
  ];
  const alteredFields = {
    protocol: 2, snapshotId: 'other', documentRef: 'docB', createdAt: 'not a date',
    original: 'other source', intended: 'truncated', status: 'rolling-back', lastErrorCode: 'verify',
  };
  for (const phase of ['prepared', 'writing']) {
    for (const [field, value] of Object.entries(alteredFields)) {
      for (const mode of ['missing', 'altered']) {
        faults.push({ name: `${phase} ${mode} ${field}`, get: async (key, storage) => {
          const record = await storage.get(key);
          if (record.status === phase) {
            if (mode === 'missing') delete record[field];
            else record[field] = value;
          }
          return record;
        } });
      }
    }
  }
  for (const fault of faults) {
    const { ports, state, store } = makePorts(src);
    const storage = ports.storage;
    if (fault.set) ports.storage = { ...storage, set: (key, record) => fault.set(key, record, storage) };
    if (fault.get) ports.storage = { ...storage, get: key => fault.get(key, storage) };
    const result = await runBulkTransaction(ports, plan, { snapshotId: 'backup', documentRef: 'docA' });
    assert.deepEqual(result, { status: 'failed', code: 'backup' }, fault.name);
    assert.deepEqual(state.writes, [], fault.name);
    assert.equal(state.text, src, fault.name);
    assert.equal(store.size, 0, fault.name);
  }
});

test('a different document identity before writing returns stale', async () => {
  const { ports, store } = makePorts(src, { switchDoc: true });
  const plan = planFor(src, tokens);
  const result = await runBulkTransaction(ports, plan, { snapshotId: 's4', documentRef: 'docA' });
  assert.equal(result.status, 'failed'); // identity mismatch is detected before writing
  assert.equal(result.code, 'stale');
});

test('a failed write that leaves the original intact never issues a rollback write', async () => {
  const { ports, state, store } = makePorts(src, { failWrite: true });
  const plan = planFor(src, tokens);
  const result = await runBulkTransaction(ports, plan, { snapshotId: 'failed', documentRef: 'docA' });
  assert.deepEqual(result, { status: 'failed', code: 'failed' });
  assert.deepEqual(state.writes, [plan.intended]);
  assert.equal(state.text, src);
  assert.equal(store.size, 0);
});

test('a verified unchanged document reports the host read-only refusal without retrying', async () => {
  const { ports, state, store } = makePorts(src);
  const plan = planFor(src, tokens);
  ports.editor.replaceDocument = async text => {
    state.writes.push(text);
    throw new Error('The document is read-only.');
  };
  const result = await runBulkTransaction(ports, plan, { snapshotId: 'read-only', documentRef: 'docA' });
  assert.deepEqual(result, { status: 'failed', code: 'bulk-read-only' });
  assert.deepEqual(state.writes, [plan.intended]);
  assert.equal(state.text, src);
  assert.equal(store.size, 0);
});

for (const change of ['switch', 'edit', 'read error']) {
  test(`a ${change} while preparing rollback preserves the recovery snapshot`, async () => {
    const { ports, state, store } = makePorts(src, { truncate: true });
    const plan = planFor(src, tokens);
    const save = ports.storage.set;
    ports.storage.set = async (key, record) => {
      await save(key, record);
      if (record.status !== 'rolling-back') return;
      if (change === 'switch') state.ref = 'docB';
      if (change === 'edit') state.text = 'user edit';
      if (change === 'read error') ports.document.read = async () => { throw new Error('read failed'); };
    };
    const result = await runBulkTransaction(ports, plan, { snapshotId: 'recover', documentRef: 'docA' });
    assert.deepEqual(result, { status: 'recovery-required', code: 'recovery', snapshotId: 'recover' });
    assert.deepEqual(state.writes, [plan.intended]);
    assert.equal(store.get('recover').status, 'recovery-required');
    assert.equal(store.get('recover').original, src);
  });
}

test('a switch during rollback prevents success verification even when the text matches', async () => {
  const { ports, state, store } = makePorts(src, { truncate: true });
  const plan = planFor(src, tokens);
  const replace = ports.editor.replaceDocument;
  ports.editor.replaceDocument = async text => {
    await replace(text);
    if (text === plan.original) state.ref = 'docB';
  };
  const result = await runBulkTransaction(ports, plan, { snapshotId: 'verify-rollback', documentRef: 'docA' });
  assert.equal(result.status, 'recovery-required');
  assert.equal(state.text, plan.original);
  assert.equal(store.get('verify-rollback').status, 'recovery-required');
});

test('write that lands on intended commits even if the API threw', async () => {
  const { ports, state } = makePorts(src, { failWrite: false });
  const plan = planFor(src, tokens);
  // Pre-set the editor to produce intended while the call "throws" is simulated
  // by a wrapper that writes then throws.
  ports.editor.replaceDocument = async next => { state.text = next; throw new Error('late throw'); };
  const result = await runBulkTransaction(ports, plan, { snapshotId: 's5', documentRef: 'docA' });
  assert.equal(result.status, 'committed');
  assert.equal(state.text, plan.intended);
});

test('bulkAccept wires the Typora host ports and commits', async () => {
  const store = new Map();
  const state = { text: src };
  const api = {
    storage: { set: async (k, v) => store.set(k, v), get: async k => store.get(k) ?? null, remove: async k => store.delete(k) },
    editor: { getMarkdown: async () => state.text, replaceDocument: async next => { state.text = next; } },
    document: { info: async () => ({ path: 'docA' }) },
  };
  const result = await bulkAccept(api, planFor(src, tokens), 'bulk1');
  assert.equal(result.status, 'committed');
  assert.equal(state.text, planFor(src, tokens).intended);
});

test('bulkAccept fails closed when the host cannot identify the document', async () => {
  const { ports, state, store } = makePorts(src);
  const api = {
    document: { info: async () => ({ name: 'Untitled' }) },
    storage: ports.storage,
    editor: { ...ports.editor, getMarkdown: ports.document.read },
  };
  assert.deepEqual(await bulkAccept(api, planFor(src, tokens), 'unknown-document'),
    { status: 'failed', code: 'unsupported' });
  assert.deepEqual(state.writes, []);
  assert.equal(store.size, 0);
});

for (const scenario of ['accept', 'reject', 'stale before write', 'stale after write', 'unexpected result']) {
  test(`untitled bulk transaction verifies the originating view: ${scenario}`, async () => {
    const { ports, state, store } = makePorts(src, { truncate: scenario === 'unexpected result' });
    const decision = scenario === 'reject' ? 'reject' : 'accept';
    const blocks = async () => [{ id: state.writes.length ? 'updated' : 'original', type: 'paragraph', text: state.text }];
    const api = {
      document: { info: async () => ({ path: null, name: 'Untitled' }), getBlocks: blocks },
      workspace: { activeFile: 'previous-document.md' },
      storage: ports.storage,
      editor: { ...ports.editor, getMarkdown: ports.document.read },
    };
    const plan = planBulkAccept(src, tokens, 'modify', decision);
    const verifiedHashes = [];
    const result = await bulkAccept(api, plan, 'untitled-test', async () => true, async () => true, async hash => {
      assert.equal(hash, await snapshotDigest(await blocks()));
      verifiedHashes.push(hash);
      return scenario !== 'stale before write' && !(scenario === 'stale after write' && state.writes.length);
    });
    if (scenario === 'stale before write') {
      assert.equal(result.code, 'stale');
      assert.deepEqual(state.writes, []);
      assert.equal(verifiedHashes.length, 1);
      assert.equal(store.size, 0);
    } else {
      assert.deepEqual(state.writes, [plan.intended]);
      assert.equal(verifiedHashes.length, 2);
      assert.notEqual(verifiedHashes[0], verifiedHashes[1]);
      if (scenario === 'accept' || scenario === 'reject') {
        assert.equal(result.code, 'done');
        assert.equal(state.text, plan.intended);
        assert.equal(store.size, 0);
      } else {
        assert.equal(result.code, 'recovery');
        assert.equal(store.get('untitled-test').status, 'recovery-required');
        assert.equal(store.get('untitled-test').documentRef, 'untitled:untitled-test');
      }
    }
  });
}

test('bulkAcceptFlow reads full markdown, indexes, plans and commits', async () => {
  const store = new Map();
  const state = { text: '前言 {++甲++} 结尾' };
  const api = {
    document: { getBlocks: async () => [{ id: 'doc', type: 'paragraph', text: state.text }] },
    storage: { set: async (k, v) => store.set(k, v), get: async k => store.get(k) ?? null, remove: async k => store.delete(k) },
    editor: { getMarkdown: async () => state.text, replaceDocument: async next => { state.text = next; } },
    workspace: { activeFile: 'docA' },
  };
  const result = await bulkAcceptFlow(api, 'flow1');
  assert.equal(result.status, 'committed');
  assert.equal(state.text, '前言 甲 结尾');
});

test('bulkAcceptFlow preserves invalid threads while accepting valid changes', async () => {
  const first = '{>>rc-a1b2c3|A|2026-10-02|NOTE: first<<}';
  const second = '{>>rc-a1b2c3|A|2026-10-02|NOTE: duplicate<<}';
  const malformed = '{>>rc-b1c2d3|NOTE: missing slots<<}';
  const initial = `${first}\n\n{++new++}\n\n${second}\n\n${malformed}`;
  const { ports, state } = makePorts(initial);
  const api = {
    storage: ports.storage,
    editor: { ...ports.editor, getMarkdown: ports.document.read },
    workspace: { activeFile: 'docA' },
  };
  api.document = { getBlocks: async () => [first, '{++new++}', second, malformed].map((text, id) => ({ id, type: 'paragraph', text })) };
  const result = await bulkAcceptFlow(api, 'invalid-thread');
  assert.equal(result.status, 'committed');
  assert.equal(result.plan.count, 1);
  assert.deepEqual(state.writes, [`${first}\n\nnew\n\n${second}\n\n${malformed}`]);
});

test('bulkAcceptFlow preserves excluded code, tables and footnotes in a 250-paragraph document', async () => {
  const paragraphs = Array.from({ length: 250 }, (_, i) => `P${i + 1} 中文🌱 {++重复++}`);
  const code = '~~~md\r\n{++围栏代码++}\r\n~~~';
  const indented = '    {++缩进代码++}';
  const table = '| A | B |\r\n| --- | --- |\r\n| {++跨格 | 标记++} |';
  const footnote = '==脚注锚点==[^note]';
  const definition = '[^note]: {++定义正文++}';
  const repeated = '{++完全相同++}';
  const body = [...paragraphs, code, indented, table, footnote, definition, repeated, repeated];
  const kinds = [...paragraphs.map(() => 'paragraph'), 'fence', 'indented_code', 'table',
    'paragraph', 'def_footnote', 'paragraph', 'paragraph'];
  const { ports, state } = makePorts(body.join('\r\n\r\n'));
  const api = {
    document: { getBlocks: async () => body.map((text, id) => ({ id, type: kinds[id], text })) },
    storage: ports.storage,
    editor: { ...ports.editor, getMarkdown: ports.document.read },
    workspace: { activeFile: 'docA' },
  };
  const result = await bulkAcceptFlow(api, 'bulk-250');
  assert.equal(result.status, 'committed');
  assert.equal(result.plan.count, 252);
  const expected = [...paragraphs.map(text => text.replace('{++重复++}', '重复')),
    code, indented, table, footnote, definition, '完全相同', '完全相同'].join('\r\n\r\n');
  assert.deepEqual(state.writes, [expected]);
  assert.equal(state.text, expected);
});

test('bulkAcceptFlow rejects ambiguous block alignment before persisting a backup', async () => {
  const text = '{++正文++}';
  const { ports, state, store } = makePorts(`${text}\n\n~~~\n${text}\n~~~`);
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    storage: ports.storage,
    editor: { ...ports.editor, getMarkdown: ports.document.read },
    workspace: { activeFile: 'docA' },
  };
  assert.deepEqual(await bulkAcceptFlow(api, 'ambiguous'), { status: 'failed', code: 'stale' });
  assert.deepEqual(state.writes, []);
  assert.equal(store.size, 0);
});

test('inspect recognizes bulk-accept requests', async () => {
  const blocks = [{ id: 'p', type: 'paragraph', text: 'x' }];
  const api = { document: { getBlocks: async () => blocks } };
  const request = { first: 'p', action: 'bulk-accept', hash: await snapshotDigest(blocks) };
  assert.equal((await inspect(api, request, { 'G-BULK': 'available' })).code, 'bulk');
  assert.equal((await inspect(api, request)).code, 'unsupported');
  blocks[0].text = 'changed';
  assert.deepEqual(await inspect(api, request, { 'G-BULK': 'available' }), { code: 'stale' });
});

test('runBulkTransaction returns unsupported when the host lacks full-text ports', async () => {
  const partial = { storage: {}, editor: {}, document: {} };
  const plan = planFor(src, tokens);
  const result = await runBulkTransaction(partial, plan, { snapshotId: 's', documentRef: 'docA' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'unsupported');
});

for (const decision of ['accept', 'reject']) {
  test(`Worker focuses verified Markdown before bulk ${decision}`, async () => {
    const { ports, state } = makePorts(src);
    const position = { blockId: 'p', offset: 2 };
    let focused = false;
    const api = {
      document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text: state.text }] },
      storage: ports.storage,
      editor: {
        getSelection: async () => ({ anchor: position, focus: position }),
        getMarkdown: ports.document.read,
        async replaceDocument(text) {
          if (!focused) throw new Error('The document is read-only.');
          await ports.editor.replaceDocument(text);
        },
      },
      workspace: { activeFile: 'docA' },
    };
    const request = { first: 'p', action: 'bulk-accept', decision, focusEditor: true,
      hash: await snapshotDigest(await api.document.getBlocks()) };
    const gates = { 'G-BULK': 'available' };
    const captured = await inspect(api, request, gates);
    const focus = async (phase, acknowledgement, target) => {
      assert.equal(phase, 'select');
      assert.equal(acknowledgement, 'selected');
      assert.deepEqual(target, { block: { blockId: 'p', source: src }, start: 2, end: 2 });
      assert.deepEqual(state.writes, []);
      focused = true;
      return true;
    };
    assert.equal(await perform(api, captured, async () => true, null, gates, focus), 'done');
    assert.deepEqual(state.writes, [planBulkAccept(src, tokens, 'modify', decision).intended]);
  });
}

for (const scenario of ['locked', 'changed', 'write refused']) {
  test(`bulk approval stops without prompting for another editor click: ${scenario}`, async () => {
    const { ports, state, store } = makePorts(src);
    const phases = [];
    let attempts = 0;
    const api = {
      document: { info: async () => ({ path: 'docA' }), getBlocks: async () => [{ id: 'p', type: 'paragraph', text: state.text }] },
      storage: ports.storage,
      editor: {
        getMarkdown: ports.document.read,
        getSelection: async () => null,
        async replaceDocument() {
          attempts += 1;
          throw new Error('The document is read-only.');
        },
      },
    };
    const request = { first: 'p', action: 'bulk-accept', focusEditor: true,
      hash: await snapshotDigest(await api.document.getBlocks()) };
    const gates = { 'G-BULK': 'available' };
    const captured = await inspect(api, request, gates);
    const result = await perform(api, captured, async () => true, null, gates, async (phase, field) => {
      phases.push([phase, field]);
      if (scenario === 'changed') state.text += ' user edit';
      return scenario !== 'locked';
    });
    assert.equal(result, scenario === 'changed' ? 'stale' : 'bulk-read-only');
    assert.deepEqual(phases, [['select', 'selected']]);
    assert.equal(attempts, scenario === 'write refused' ? 1 : 0);
    assert.deepEqual(state.writes, []);
    assert.equal(state.text, scenario === 'changed' ? src + ' user edit' : src);
    assert.equal(store.size, 0);
  });
}

test('Worker refuses bulk confirmation that went stale during snapshot persistence', async () => {
  const { ports, state, store } = makePorts(src);
  let blockId = 'p';
  const api = {
    document: { getBlocks: async () => [{ id: blockId, type: 'paragraph', text: state.text }] },
    storage: { ...ports.storage, async set(key, value) {
      await ports.storage.set(key, value);
      if (value.status === 'writing') blockId = 'other-document';
    } },
    editor: { ...ports.editor, getMarkdown: ports.document.read },
    workspace: { activeFile: 'docA' },
  };
  const request = { first: 'p', action: 'bulk-accept', hash: await snapshotDigest(await api.document.getBlocks()) };
  const gates = { 'G-BULK': 'available' };
  const captured = await inspect(api, request, gates);
  assert.equal(captured.code, 'bulk');
  assert.equal(await perform(api, captured, async () => true, null, gates), 'stale');
  assert.deepEqual(state.writes, []);
  assert.equal(store.size, 0);
});

for (const expireAt of ['write', 'rollback preparation', 'rollback write']) {
  test(`Worker preserves the backup when the request expires during ${expireAt}`, async () => {
    const { ports, state, store } = makePorts(src, { truncate: expireAt !== 'write' });
    let live = true;
    const api = {
      document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text: state.text }] },
      storage: { ...ports.storage, async set(key, value) {
        await ports.storage.set(key, value);
        if (expireAt === 'rollback preparation' && value.status === 'rolling-back') live = false;
      } },
      editor: { getMarkdown: ports.document.read, async replaceDocument(text) {
        await ports.editor.replaceDocument(text);
        if (expireAt === 'write' || (expireAt === 'rollback write' && text === src)) live = false;
      } },
      workspace: { activeFile: 'docA' },
    };
    const gates = { 'G-BULK': 'available' };
    const request = { first: 'p', action: 'bulk-accept', hash: await snapshotDigest(await api.document.getBlocks()) };
    const captured = await inspect(api, request, gates);
    assert.equal(captured.code, 'bulk');
    assert.equal(await perform(api, captured, async () => live, null, gates), 'recovery');
    assert.equal(store.size, 1);
    const [backup] = store.values();
    assert.equal(backup.status, 'recovery-required');
    assert.equal(backup.original, src);
    assert.deepEqual(state.writes, expireAt === 'rollback write' ? [backup.intended, src] : [backup.intended]);
  });
}

test('perform bulk branch returns unsupported when editor lacks getMarkdown/replaceDocument', async () => {
  const captured = { code: 'bulk', req: { first: 'p', action: 'bulk-accept' } };
  const api = { editor: {} };
  const code = await perform(api, captured, async () => true, null, { 'G-BULK': 'available' });
  assert.equal(code, 'unsupported');
});
