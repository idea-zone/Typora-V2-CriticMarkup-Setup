import assert from 'node:assert/strict';
import test from 'node:test';
import { captureSelection } from '../src/extension/views/edit.js';
import { indexDocument } from '../src/extension/views/review-index.js';
import { normalizeBlocks } from '../src/extension/views/snapshot.js';
import { fixtureMatches, summarizeIndex } from '../src/probe/diagnostics/cases.js';
import { checkProbeStorage } from '../src/probe/storage-check.js';
import { activate, checkProbeSelection } from '../src/probe/source-check.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const probeManifest = JSON.parse(readFileSync(join(root, 'src/probe/typora-extension.json'), 'utf8'));

const block = (id, text, type = 'paragraph', parent) => ({ id, text, type, parent });
const analyze = raw => {
  const blocks = normalizeBlocks(raw);
  return {
    ...fixtureMatches(blocks),
    ...summarizeIndex(indexDocument({ documentSession: 1, revision: 1, blocks })),
  };
};

test('probe manifest is isolated, read-only and exposes only probe commands', () => {
  assert.equal(probeManifest.id, 'bug320.criticmarkup-probe');
  assert.equal(probeManifest.version, '1.0.18');
  assert.deepEqual(probeManifest.permissions, { document: 'read' });
  assert.deepEqual(probeManifest.contributes.commands.map(command => command.id),
    ['check-selection', 'check-markdown', 'storage-seed', 'storage-verify', 'storage-clear',
      'storage-persist-seed', 'storage-persist-verify', 'storage-persist-clear']);
});

test('selection probe verifies source offsets and refuses non-fixture input', async () => {
  let text = 'selection-only-40b1';
  let markdown = '# CriticMarkup selection probe\n\n' + text;
  const selection = { anchor: { blockId: 'p', offset: 9 }, focus: { blockId: 'p', offset: 0 }, markdown: 'selection' };
  let reads = 0;
  const api = {
    editor: { getMarkdown: async () => markdown, getSelection: async () => { reads++; return selection; } },
    document: { getBlocks: async () => [{ id: 'p', text }] },
  };
  assert.deepEqual(await checkProbeSelection(api), { code: 'exact', direction: 'reverse', length: 9 });
  [selection.anchor, selection.focus] = [selection.focus, selection.anchor];
  assert.deepEqual(await checkProbeSelection(api), { code: 'exact', direction: 'forward', length: 9 });
  selection.markdown = 'mismatch';
  assert.equal(await checkProbeSelection(api), 'markdown-mismatch');
  markdown = 'unrelated document';
  assert.equal(await checkProbeSelection(api), 'fixture-mismatch');
  assert.equal(reads, 3);
  text = '中🌱e\u0301尾';
  markdown = '# CriticMarkup Unicode selection probe\n\n' + text;
  selection.anchor.offset = 0;
  selection.focus.offset = 6;
  selection.markdown = text;
  assert.deepEqual(await checkProbeSelection(api), { code: 'exact', direction: 'forward', length: 6 });
  selection.anchor.blockId = 'heading';
  assert.equal(await checkProbeSelection(api), 'cross-block');
  text = 'cell-left-118';
  markdown = '# CriticMarkup table selection probe\n\n| Left | Right |\n| --- | --- |\n| cell-left-118 | cell-right-118 |';
  api.document.getBlocks = async () => [{ id: 'p', type: 'table_cell', text }];
  selection.anchor = { blockId: 'p', offset: 0 };
  selection.focus = { blockId: 'p', offset: text.length };
  selection.markdown = text;
  assert.deepEqual(await checkProbeSelection(api), { code: 'exact', direction: 'forward', length: 13, blockKind: 'table-cell' });
  const blocks = await api.document.getBlocks();
  api.document.getBlocks = async () => [...blocks, { id: 'q', type: 'table_cell', text: 'cell-right-118' }];
  selection.focus.blockId = 'q';
  assert.deepEqual(await checkProbeSelection(api, captureSelection), {
    code: 'cross-block', anchorKind: 'left-cell', focusKind: 'right-cell', preflight: 'cross',
  });
});

test('renaming review text changes neither ordinary document counts nor formats', () => {
  const samples = label => [
    '{++增加' + label + '++}', '{--减少' + label + '--}', '{~~旧~>新' + label + '~~}',
    '{==高亮' + label + '==}', '{>>独立评论' + label + '<<}',
    '{author="张三" date="2026-11-18">>内容' + label + '<<}',
  ].map((text, id) => block(id, text));
  const first = analyze(samples(''));
  assert.deepEqual(first, analyze(samples('不同正文')));
  assert.deepEqual(first.items, { addition: 1, deletion: 1, substitution: 1, highlight: 1, comment: 2 });
  assert.deepEqual(first.formats, { native: 1, 'rc-pipe': 0, 'named-attributes': 1, footnote: 0 });
  assert.equal(first.fixture, undefined);
  assert.deepEqual(first.checks, []);
});

test('only a fixture snapshot reports missing delimiters and original source spans', () => {
  const blocks = [
    block('heading', '# CriticMarkup V1 探针夹具', 'heading'),
    block('addition', '新增甲'),
    block('p1', '😀 甲 {++重复++}\r\n结尾'),
    block('p2', '😀 乙 {++重复++}'),
    block('table', '| {>>rc-2\\|李四\\|2026-11-18\\|ASK: 表格意见<<} |', 'table'),
    block('note', '[^probenote]: 定义正文\r\n    续行正文', 'def_footnote'),
  ];
  const report = analyze(blocks);
  const check = label => report.checks.find(item => item.label === label);
  assert.equal(report.fixture, 'main');
  assert.deepEqual(check('新增').matches, []);
  assert.equal(check('脚注续行').matches[0].kind, 'def_footnote');
  assert.equal(check('表格转义').matches[0].kind, 'table');
  assert.deepEqual(check('段落一').targets, [{ blockId: 'p1', from: 5, to: 13 }]);
  assert.deepEqual(check('段落二').targets, [{ blockId: 'p2', from: 5, to: 13 }]);
  assert.equal(check('未保存编辑').optional, true);
  assert.equal(analyze(blocks.slice(1)).checks.length, 0);
});

test('fixture targets use unique leaf blocks and distinguish the switch fixture', () => {
  const target = '{++列表项++}';
  const main = analyze([
    block('heading', 'CriticMarkup V1 探针夹具', 'heading'),
    block('list', '- ' + target, 'list'), block('item', target, 'list_item', 'list'),
  ]);
  assert.deepEqual(main.checks.find(({ label }) => label === '列表').targets,
    [{ blockId: 'item', from: 0, to: target.length }]);
  const switched = analyze([
    block('heading', 'CriticMarkup V1 第二份夹具', 'heading'), block('p', '{++第二个文档++}'),
  ]);
  assert.equal(switched.fixture, 'switch');
  assert.equal(switched.checks.length, 1);
  assert.equal(switched.checks[0].matches.length, 1);
});

test('probe commands can seed, reopen, verify and clear five synthetic snapshots', async () => {
  const saved = new Map();
  const storage = {
    async get(key) { return saved.get(key); },
    async set(key, record) { saved.set(key, structuredClone(record)); },
    async remove(key) {
      if (!saved.delete(key)) throw new Error('Missing key');
    },
  };
  const toasts = [];
  let commands = new Map();
  const prior = globalThis.typora;
  globalThis.typora = {
    storage,
    commands: { register(id, handler) { commands.set(id, handler); return { dispose: () => commands.delete(id) }; } },
    ui: { toast: value => toasts.push(value) },
  };
  const subscriptions = [];
  try {
    activate({ subscriptions });
    assert.deepEqual([...commands.keys()].sort(), probeManifest.contributes.commands.map(command => command.id).sort());
    const persistKey = 'probe-persist-snapshot-v1';
    const persistReceipt = 'probe-persist-receipt-v1';
    await commands.get('storage-persist-verify')();
    assert.equal(saved.get(persistReceipt).code, 'absent');
    assert.equal(saved.has(persistKey), false);
    await commands.get('storage-persist-seed')();
    const original = structuredClone(saved.get(persistKey));
    assert.equal(saved.get(persistReceipt).code, 'seeded');
    assert.equal(saved.get(persistReceipt).count, 1);
    assert.ok(saved.get(persistReceipt).bytes >= 1024 * 1024);
    await commands.get('storage-seed')();
    const size = toasts.at(-1).match(/^\[seeded\].* (\d+) UTF-8/u)[1];
    assert.ok(Number(size) >= 5 * 1024 * 1024);
    assert.equal(saved.size, 8);
    const set = storage.set;
    storage.set = async (key, record) => {
      assert.notEqual(key, persistKey, 'verification must not write the snapshot');
      await set.call(storage, key, record);
    };
    for (const subscription of subscriptions.splice(0)) subscription.dispose();
    assert.equal(commands.size, 0);
    commands = new Map();
    activate({ subscriptions });
    await commands.get('storage-persist-verify')();
    assert.equal(saved.get(persistReceipt).code, 'verified');
    assert.deepEqual(saved.get(persistKey), original);
    await commands.get('storage-persist-clear')();
    assert.equal(saved.get(persistReceipt).code, 'cleared');
    assert.equal(saved.has(persistKey), false);
    await commands.get('storage-verify')();
    assert.match(toasts.at(-1), new RegExp(`^\\[verified\\].* ${size} UTF-8`, 'u'));
    const receiptKey = 'probe-bulk-receipt-v1';
    const { recordedAt, ...receipt } = saved.get(receiptKey);
    assert.ok(Number.isFinite(Date.parse(recordedAt)));
    assert.deepEqual(receipt, { action: 'verify', code: 'verified', bytes: Number(size), count: 5, phase: null, slot: 0, category: null });
    saved.delete('probe-bulk-storage-v1');
    await commands.get('storage-clear')();
    assert.match(toasts.at(-1), /^\[cleared\]/u);
    assert.deepEqual([...saved.keys()].sort(), [receiptKey, persistReceipt].sort());
    const { recordedAt: clearedAt, ...cleared } = saved.get(receiptKey);
    assert.ok(Number.isFinite(Date.parse(clearedAt)));
    assert.deepEqual(cleared, { action: 'clear', code: 'cleared', bytes: 0, count: 0, phase: null, slot: 0, category: null });
    assert.doesNotMatch(toasts.join(' '), /synthetic:|段落 250|\{\+\+/u);
  } finally {
    for (const subscription of subscriptions) subscription.dispose();
    if (prior === undefined) delete globalThis.typora;
    else globalThis.typora = prior;
  }
});

test('storage probe reports silent writes, altered fields and silent removal without replacing data', async () => {
  const records = new Map();
  let mode = 'drop';
  const storage = {
    async get(key) { return records.get(key); },
    async set(key, value) { if (mode !== 'drop') records.set(key, { ...value }); },
    async remove() {},
  };
  assert.deepEqual(await checkProbeStorage(storage, 'seed'), { code: 'write-unverified' });
  mode = 'write';
  assert.equal((await checkProbeStorage(storage, 'seed')).code, 'seeded');
  assert.deepEqual(await checkProbeStorage(storage, 'clear'), { code: 'remove-unverified' });
  const record = records.get('probe-bulk-storage-v1-5');
  record.intended = 'truncated';
  const tampered = structuredClone(records);
  for (const action of ['seed', 'verify', 'clear']) {
    assert.deepEqual(await checkProbeStorage(storage, action), { code: 'mismatch' });
    assert.deepEqual(records, tampered);
  }
});

test('Beta table and list containers carry structure while descendant text carries the marks', () => {
  const raw = [
    block('table', undefined, 'table'), block('row', undefined, 'table_row', 'table'),
    block('cell', '{>>rc-2\\|李四\\|2026-11-18\\|ASK: 表格意见<<}', 'table_cell', 'row'),
    block('list', undefined, 'list'), block('item', undefined, 'list_item', 'list'),
    block('paragraph', '{++列表项++}', 'paragraph', 'item'),
  ];
  const normalized = normalizeBlocks(raw);
  const index = indexDocument({ documentSession: 1, revision: 1, blocks: normalized });
  assert.deepEqual(index.items.map(({ anchor, kind }) => [anchor.range.blockId, kind]), [
    ['cell', 'comment'], ['paragraph', 'addition'],
  ]);
  assert.equal(index.items[0].comments[0].format, 'rc-pipe');
  assert.throws(() => normalizeBlocks([block('table', undefined, 'table')]), /Unsupported document block shape/u);
  assert.throws(() => normalizeBlocks([block('paragraph', undefined)]), /Unsupported document block shape/u);
});
