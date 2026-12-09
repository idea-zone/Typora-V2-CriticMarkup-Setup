import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexDocument } from '../src/extension/views/review-index.js';
import { tokensFromItems } from '../src/extension/views/tokens.js';
import { applyEdits, cleanTextAll, projectAccepted, resolveTokenEdit } from '../src/extension/views/resolution.js';
import { planBulkAccept } from '../src/extension/views/transaction.js';
import { loadSettings } from '../src/extension/views/settings.js';
import { inspect, applyRangeReplace } from '../src/extension/main.js';
import { digest } from '../src/extension/views/requests.js';

function index(source, kind = 'paragraph') {
  return indexDocument({ documentSession: 1, revision: 1, blocks: [{ blockId: 'p', kind, source }] });
}
function tokens(source, kind) {
  return tokensFromItems(source, index(source, kind).items);
}
function resolve(source, operation, mode, thread) {
  const [token] = tokens(source);
  assert.ok(token);
  return applyEdits(source, [resolveTokenEdit(token, operation, mode, thread)]);
}

const matrix = [
  ['新增', '{++is ++}', 'is ', '', 'is ', '~~{++is ++}~~'],
  ['删除', '{--is --}', '', 'is ', '~~{--is --}~~', 'is '],
  ['替换', '{~~is ~>not ~~}', 'not ', 'is ', '~~{--is --}~~not ', 'is ~~{++not ++}~~'],
];
for (const [label, markup, modifyAccept, modifyReject, markAccept, markReject] of matrix) {
  for (const [mode, action, expected] of [
    ['modify', 'accept', modifyAccept], ['modify', 'reject', modifyReject],
    ['mark', 'accept', markAccept], ['mark', 'reject', markReject],
  ]) {
    test(`${label} · ${mode} · ${action} writes exact Markdown in single and bulk plans`, () => {
      const source = `This is ${markup}a test.`;
      const intended = `This is ${expected}a test.`;
      assert.equal(resolve(source, action, mode), intended);
      assert.equal(planBulkAccept(source, tokens(source), mode, action).intended, intended);
    });
  }
}

test('standalone and anchored comments resolve or delete without losing anchor text', () => {
  for (const anchor of ['test', '{==test==}']) {
    const raw = '{>>ASK: 是否需要修改？<<}';
    const source = `This is a ${anchor}${raw}.`;
    assert.equal(resolve(source, 'resolve', 'modify'), 'This is a test.');
    assert.equal(resolve(source, 'resolve', 'mark'), `This is a test~~${raw}~~.`);
    assert.equal(resolve(source, 'delete', 'mark'), 'This is a test.');
    assert.equal(resolve(source, 'delete', 'modify'), 'This is a test.');
  }
});

test('shared anchor survives one thread resolution until the last pending thread resolves', () => {
  const source = '{==test==}{>>ASK: 第一条<<}{>>NOTE: 第二条<<}';
  const first = resolve(source, 'resolve', 'mark', 0);
  assert.equal(first, '{==test==}~~{>>ASK: 第一条<<}~~{>>NOTE: 第二条<<}');
  assert.equal(index(first).items[0].threads.length, 2);
  assert.equal(resolve(first, 'resolve', 'mark', 0), first);
  assert.equal(resolve(first, 'resolve', 'modify', 1), 'test~~{>>ASK: 第一条<<}~~');
});

test('thread root and replies are preserved byte-for-byte inside a single outer shell', () => {
  const thread = '{>>rc-001|张三|2026-12-04|ASK: 是否需要修改？<<}\t{>>rc-001|李四|2026-12-04|REPLY: 不需要修改。<<}';
  const source = `{==test==}${thread}`;
  const output = resolve(source, 'resolve', 'mark');
  assert.equal(output, `test~~${thread}~~`);
  const item = index(output).items[0];
  assert.equal(item.reviewWrapped, true);
  assert.equal(item.threads[0].replies.length, 1);
  assert.equal(resolve(output, 'resolve', 'modify'), output);
  assert.equal(resolve(output, 'delete', 'modify'), 'test\t');
  assert.equal(resolve(source, 'resolve', 'modify'), 'test\t');
});

test('clean text and accepted preview never revive handled content or remove ordinary strike', () => {
  const source = '~~normal~~ ~~{++reject++}~~~~{--deleted--}~~~~{==rejected highlight==}~~ **bold** ~~{>>NOTE: 已解决<<}~~';
  const parsed = tokens(source);
  assert.equal(parsed.length, 4);
  assert.ok(parsed.every(token => token.reviewWrapped));
  assert.equal(cleanTextAll(source, parsed), '~~normal~~  **bold** ');
  assert.equal(projectAccepted(source, parsed).segments.map(s => s.text).join(''), '~~normal~~  **bold** ');
  for (const mode of ['modify', 'mark']) {
    assert.equal(planBulkAccept(source, parsed, mode).count, 0);
    assert.equal(planBulkAccept(source, parsed, mode, 'reject').intended, source);
  }
});

test('separate ordinary strike delimiters do not make an intervening mark handled', () => {
  const source = '~~left~~{++new++}~~right~~';
  assert.equal(tokens(source)[0].reviewWrapped, undefined);
  assert.equal(cleanTextAll(source, tokens(source)), '~~left~~new~~right~~');
});

test('both bulk decisions preserve standalone highlights, comments and attached threads byte-for-byte', () => {
  const notes = '{==单独==} {>>first<<} {==锚==}{>>rc-note|A||NOTE: 正文<<}{>>rc-note|B||REPLY: 回复<<}';
  const source = `{++A++} ${notes} {--B--}`;
  for (const [mode, decision, expected] of [
    ['modify', 'accept', `A ${notes} `], ['modify', 'reject', ` ${notes} B`],
    ['mark', 'accept', `A ${notes} ~~{--B--}~~`], ['mark', 'reject', `~~{++A++}~~ ${notes} B`],
  ]) {
    const plan = planBulkAccept(source, tokens(source), mode, decision);
    assert.equal(plan.count, 2);
    assert.equal(plan.intended, expected);
    assert.equal(planBulkAccept(notes, tokens(notes), mode, decision).count, 0);
  }
  assert.equal(loadSettings().resolutionMode, 'modify');
  assert.equal(loadSettings({ resolutionMode: 'mark' }).resolutionMode, 'mark');
});

test('requested examples preserve punctuation and trailing spaces', () => {
  const version = '当前版本为{~~V1.0~>V2.0~~}。';
  assert.equal(resolve(version, 'accept', 'mark'), '当前版本为~~{--V1.0--}~~V2.0。');
  assert.equal(resolve(version, 'reject', 'mark'), '当前版本为V1.0~~{++V2.0++}~~。');
  const mixed = '~~{++A++}~~ {++B++} ~~{--C--}~~ {--D--}';
  assert.equal(planBulkAccept(mixed, tokens(mixed)).intended, '~~{++A++}~~ B ~~{--C--}~~ ');
  for (const mode of ['modify', 'mark']) {
    assert.equal(resolve('请检查{==这段内容==}。', 'reject', mode), '请检查这段内容。');
  }
});

test('adjacent revisions remain handled and an intervening comment remains open after reloading', async () => {
  const source = '{++同样++}{>>NOTE: 中间<<}{++同样++}';
  const output = planBulkAccept(source, tokens(source), 'mark', 'reject').intended;
  assert.equal(output, '~~{++同样++}~~{>>NOTE: 中间<<}~~{++同样++}~~');
  const dir = await mkdtemp(join(tmpdir(), 'criticmarkup-review-'));
  try {
    const file = join(dir, 'review.md');
    await writeFile(file, output, 'utf8');
    const saved = await readFile(file, 'utf8');
    assert.equal(saved, output);
    const reopened = index(saved);
    assert.equal(reopened.items.length, 3);
    assert.deepEqual(reopened.items.map(item => item.reviewWrapped), [true, false, true]);
    assert.equal(planBulkAccept(saved, tokensFromItems(saved, reopened.items)).intended, output);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('inline code, code blocks and incomplete markers survive bulk review', () => {
  const source = '`{++示例++}` {~~缺少分隔~~} {++真实++} {--没有结束';
  assert.equal(planBulkAccept(source, tokens(source), 'modify').intended,
    '`{++示例++}` {~~缺少分隔~~} 真实 {--没有结束');
  const fenced = '```md\n{++示例++}{>>示例<<}\n```';
  assert.equal(planBulkAccept(fenced, tokens(fenced, 'fence'), 'mark', 'reject').intended, fenced);
});

test('conflicting generated delimiter is rejected without changing the discarded text', () => {
  const source = '{~~old --} text~>new~~}';
  assert.throws(() => resolve(source, 'accept', 'mark'), /conflicting delimiter/u);
  assert.equal(resolve(source, 'accept', 'modify'), 'new');
});

test('Worker blocks stale accept and reject actions on highlights and comment threads', async () => {
  const thread = '{>>rc-001|张三|2026-12-04|ASK: same<<}' +
    '{>>rc-001|Ada|2026-12-05|REPLY: first reply<<}{>>rc-001|李四|2026-12-05|REPLY: **第二条**<<}';
  const duplicate = '{>>NOTE: duplicate<<}';
  const text = `${duplicate} ${duplicate} then {==锚==}${thread} {==独立高亮==}`;
  let writes = 0;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    settings: { get: () => ({ resolutionMode: 'mark' }) },
    editor: { replaceRange: async () => { writes += 1; } },
  };
  const gates = { 'G-WRITE': 'available' };
  for (const { from, to, raw, anchorRange } of tokens(text)) {
    for (const decision of ['accept', 'reject']) {
      const request = { action: 'resolve', decision, first: 'p', blockId: 'p', reviewAnchor: anchorRange?.start ?? from,
        start: from, end: to, expected: raw, text: '', hash: await digest(raw) };
      assert.equal((await inspect(api, request, gates)).code, 'unsupported');
      assert.equal(await applyRangeReplace(api, request), 'stale');
    }
  }
  assert.equal(writes, 0);
});

test('deleting a standalone highlight removes only its markup and keeps the annotated text', async () => {
  let text = '前 {==**高亮**==} {>>旁边的批注<<}';
  const [token] = tokens(text);
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    settings: { get: () => ({ resolutionMode: 'mark' }) },
    editor: { replaceRange: async ({ anchor, focus }, replacement) => {
      text = text.slice(0, anchor.offset) + replacement + text.slice(focus.offset);
    } },
  };
  const request = { action: 'resolve', decision: 'delete', first: 'p', blockId: 'p', reviewAnchor: token.from,
    start: token.from, end: token.to, expected: token.raw, hash: await digest(token.raw) };
  const captured = await inspect(api, request, { 'G-WRITE': 'available' });
  assert.equal(captured.code, 'range');
  assert.equal(await applyRangeReplace(api, captured.req), 'done');
  assert.equal(text, '前 **高亮** {>>旁边的批注<<}');
});

test('Worker plans with the current mode and rejects a settings change before apply', async () => {
  const source = '{-- old --}';
  let mode = 'mark';
  let writes = 0;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text: source }] },
    settings: { get: () => ({ resolutionMode: mode }) },
    editor: { replaceRange: async () => { writes += 1; } },
  };
  const req = { action: 'resolve', decision: 'accept', first: 'p', blockId: 'p', reviewAnchor: 0,
    start: 0, end: source.length, expected: source, hash: await digest(source) };
  const gates = { 'G-WRITE': 'available' };
  const captured = await inspect(api, req, gates);
  assert.equal(captured.req.text, `~~${source}~~`);
  mode = 'modify';
  assert.equal(await applyRangeReplace(api, captured.req), 'stale');
  assert.equal(writes, 0);
  assert.equal((await inspect(api, req, gates)).req.text, '');
});

test('table, list and multiline text retain whitespace, nested Markdown, and escapes', () => {
  const table = '| {~~**A**\\|B~>X\\|Y~~} | {++ Z ++} |';
  assert.equal(planBulkAccept(table, tokens(table, 'table_row'), 'modify').intended, '| X\\|Y |  Z  |');
  const list = '- {++ **A**\r\n  B ++} and \\{++literal++}';
  assert.equal(planBulkAccept(list, tokens(list, 'list_item'), 'modify').intended, '-  **A**\r\n  B  and \\{++literal++}');
});
