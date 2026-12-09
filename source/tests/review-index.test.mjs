import assert from 'node:assert/strict';
import test from 'node:test';
import { indexDocument } from '../src/extension/views/review-index.js';
import { resolveAnchor } from '../src/extension/views/locate.js';

const block = (blockId, source, kind = 'paragraph', parent) => ({ blockId, source, kind, parent });
const snapshot = (...blocks) => ({ documentSession: 1, revision: 1, blocks });
const index = (...blocks) => indexDocument(snapshot(...blocks));
const values = result => result.items.map(({ viewNumber, kind }) => [viewNumber, kind]);

test('F01 emits the five standard marks, source ranges, and both substitution sides', () => {
  const source = '😀 {++新++} {--旧--} {~~左~>右~~} {==锚==} {>>原生<<}';
  const result = index(block('p', source));
  assert.deepEqual(values(result), [[1, 'addition'], [2, 'deletion'], [3, 'substitution'], [4, 'highlight'], [5, 'comment']]);
  assert.equal(result.items[0].anchor.range.start, 3);
  assert.equal(result.items[0].newText, '新');
  assert.equal(result.items[1].oldText, '旧');
  assert.equal(result.items[2].oldText, '左');
  assert.equal(result.items[2].newText, '右');
  assert.equal(result.items[3].anchorText, '锚');
  assert.equal(result.items[4].comments[0].body, '原生');
  for (const { anchor } of result.items) {
    assert.equal(source.slice(anchor.range.start, anchor.range.end), anchor.expectedText);
  }
  assert.deepEqual(result.diagnostics, []);
});

test('F02 parses exact date, pipe escaping, named attributes, and malformed metadata', () => {
  // Distinct rc-IDs so this format test does not also trip thread validation.
  const plain = '{>>rc-42|张三| 2026-11-18 |ASK: 原文|编号:甲<<}';
  const alt = '{>>rc-43\\|张三\\| 2026-11-18 \\|ASK: 原文\\|编号:甲\\n第二行<<}';
  const native = '{>>张三|2026-11-18|ASK: 完整原文<<}';
  const broken = '{>>rc-44|张三||ASK: 无日期<<}';
  const named = '{date="2026-07-29T10:00:00Z" author="Ada">>文本\\|原样<<}';
  const unknown = '{author="Ada" owner="x">>无效头<<}';
  const result = index(block('pipes', [plain, alt, native, broken, named, unknown].join(' ')));
  const [ordinary, escaped, fallback, invalid, attrs] = result.items.map(item => item.comments[0]);
  assert.deepEqual([ordinary.format, ordinary.rcId, ordinary.author, ordinary.type, ordinary.date, ordinary.body],
    ['rc-pipe', 'rc-42', '张三', 'ASK', ' 2026-11-18 ', '原文|编号:甲']);
  assert.equal(escaped.body, '原文|编号:甲\n第二行');
  assert.equal(escaped.date, ordinary.date);
  // ADR-007: `author|date|TYPE: body` without rc-ID is parsed as metadata.
  assert.deepEqual([fallback.rcId, fallback.author, fallback.date, fallback.type, fallback.body],
    [null, '张三', '2026-11-18', 'ASK', '完整原文']);
  assert.deepEqual([invalid.author, invalid.date, invalid.type, invalid.body], ['张三', '', 'ASK', '无日期']);
  assert.equal(attrs.author, 'Ada');
  assert.equal(attrs.date, '2026-07-29T10:00:00Z');
  assert.equal(attrs.body, '文本\\|原样');
  assert.equal(result.items.length, 5);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['INVALID_METADATA']);
});

test('the index distinguishes bare explicit types from untyped prose', () => {
  const result = index(block('p', '{>>NOTE: 明确类型<<} {>>~~ASK : 已处理~~<<} {>>Summary: ordinary prose<<}'));
  const [note, ask, untyped] = result.items.map(item => item.threads[0].first);
  assert.deepEqual([note.format, note.type, note.author, note.date, note.body],
    ['native', 'NOTE', undefined, undefined, '明确类型']);
  assert.deepEqual(note.payloadFields, { typeStart: 0, typeEnd: 4, bodyStart: 6 });
  assert.deepEqual([ask.type, ask.body, ask.reviewWrapped], ['ASK', '已处理', true]);
  assert.equal(untyped.format, 'native');
  assert.equal(untyped.type, undefined);
  assert.equal(untyped.payloadFields, undefined);
  assert.equal(untyped.body, 'Summary: ordinary prose');
  assert.deepEqual(result.diagnostics, []);
});

test('legacy empty authors retain their metadata and malformed rc headers are flagged', () => {
  const legacy = '{>>rc-a1b2c3||2026-10-02|NOTE: 旧正文<<}';
  const broken = '{>>rc-b1c2d3|NOTE: 缺少字段<<}';
  const result = index(block('p', `${legacy} ${broken}`));
  const [oldComment, malformed] = result.items.map(item => item.comments[0]);
  assert.deepEqual([oldComment.rcId, oldComment.author, oldComment.date, oldComment.body],
    ['rc-a1b2c3', '', '2026-10-02', '旧正文']);
  assert.equal(malformed.metadataInvalid, true);
  assert.deepEqual(result.diagnostics.map(d => d.code), ['INVALID_METADATA']);
});

test('F03 and F04 group adjacent comments and renumber by source on insertion', () => {
  const source = '{==锚==}{>>原生<<}{>>rc-a|A|2026|ASK: 第二条<<}{author="B">>第三条<<}' +
    ' {>>评论甲<<}{>>评论乙<<}\n{>>评论丙<<} {==独立==} {++新增++}';
  const original = index(block('p', source));
  assert.deepEqual(values(original), [[1, 'comment'], [2, 'comment'], [3, 'comment'], [4, 'highlight'], [5, 'addition']]);
  assert.equal(original.items[0].anchor.expectedText, '{==锚==}');
  assert.deepEqual(original.items[0].comments.map(({ format }) => format), ['native', 'rc-pipe', 'named-attributes']);
  assert.deepEqual(original.items[1].comments.map(({ body }) => body), ['评论甲', '评论乙']);
  const next = indexDocument({ ...snapshot(block('new', '{--新条目--}'), block('p', source)), revision: 2 });
  assert.equal(next.items[1].viewNumber, 2);
  assert.notEqual(original.items[0].id, next.items[1].id);
});

test('F02 accepts quoted punctuation and diagnoses incomplete or duplicated attribute heads', () => {
  const source = '{author="A {team} >> B <<}">>正文<<} {date="2026-11-18"<<} ' +
    '{author>>缺值<<} {author="A" author="B">>重复<<} {++继续++}';
  const result = index(block('p', source));
  assert.equal(result.items[0].comments[0].author, 'A {team} >> B <<}');
  assert.equal(result.items[1].newText, '继续');
  assert.deepEqual(result.diagnostics.map(({ code }) => code), Array(3).fill('INVALID_METADATA'));
});

test('B01 skips example regions and recovers later standalone markers', () => {
  const source = '\\{++escaped++} ' + String.fromCharCode(96).repeat(2) + ' {++code++}' + String.fromCharCode(96).repeat(2) +
    ' <!-- {++html++} --> [{++label++}](https://example.test/(x)/{++target++}) ' +
    '{++unterminated {--recovered--} {++nested {--bad--} ++} ' +
    '{++cross {--cross ++} --} {~~a~>b~>c~~} {++after++}';
  const result = index(block('f', '{++fence++}', 'fences'), block('c', '{++indent++}', 'indented_code'), block('p', source));
  assert.deepEqual(result.items.map(item => item.newText ?? item.oldText), ['label', 'recovered', 'after']);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), Array(4).fill('INVALID_MARKER'));
});

test('B02 isolates table cells and retains raw escaped table source', () => {
  const pipe = '{>>rc-42\\|Ada\\|2026\\|ASK: cell\\|body<<}';
  const table = '| A | B |\r\n|---|---|\r\n| {==anchor==} | ' + pipe + ' |\r\n| {++broken | later++} {--valid--} |';
  const result = index(block('t', table, 'table'));
  assert.deepEqual(values(result), [[1, 'highlight'], [2, 'comment'], [3, 'deletion']]);
  assert.equal(result.items[1].comments[0].body, 'cell|body');
  assert.equal(result.items[1].anchor.expectedText, pipe);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['INVALID_MARKER']);
});

test('B02 resolves unique footnotes and reports missing and duplicate definitions', () => {
  const result = index(
    block('p', '==甲==[^A] ==乙==[^a] ==丙==[^b] ==丁==[^c] ==戊== [^a] [^a]'),
    block('a', '[^a]: 第一行\r\n    第二行\r\n\r\n\t第三行', 'def_footnote'),
    block('c1', '[^c]: 重复一', 'def_footnote'), block('c2', '[^C]: 重复二', 'def_footnote'),
  );
  assert.deepEqual(values(result), [[1, 'comment'], [2, 'comment']]);
  assert.deepEqual(result.items.map(item => item.anchor.expectedText), ['==甲==', '==乙==']);
  assert.equal(result.items[0].comments[0].body, '第一行\n第二行\n\n第三行');
  assert.deepEqual(result.items[0].comments[0].range, { blockId: 'p', start: 5, end: 9 });
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['FOOTNOTE_MISSING', 'FOOTNOTE_AMBIGUOUS']);
});

test('footnote comments can be disabled without changing CriticMarkup or scanning definitions as body text', () => {
  const document = snapshot(
    block('p', '==锚点==[^a] ==缺定义==[^missing] {==独立高亮==}{>>独立批注<<}{++下一项++}'),
    block('a', '[^a]: {++脚注内标记++}'),
  );
  const enabled = indexDocument(document);
  assert.deepEqual(values(enabled), [[1, 'comment'], [2, 'comment'], [3, 'addition']]);
  assert.equal(enabled.items[0].comments[0].format, 'footnote');
  assert.deepEqual(enabled.diagnostics.map(d => d.code), ['FOOTNOTE_MISSING']);
  const disabled = indexDocument(document, { footnoteCommentsEnabled: false });
  assert.deepEqual(values(disabled), [[1, 'comment'], [2, 'addition']]);
  assert.equal(disabled.items[0].comments[0].format, 'native');
  assert.deepEqual(disabled.diagnostics, []);
});

test('B02 scans each normalized leaf once and excludes children of a definition', () => {
  const mark = '{++child++}';
  const result = index(block('list', mark, 'list'), block('item', mark, 'list_item', 'list'),
    block('text', mark, 'paragraph', 'item'), block('def', '[^x]: {++hidden++}', 'def_footnote'),
    block('def-text', '{++hidden++}', 'paragraph', 'def'));
  assert.deepEqual(result.items.map(item => item.anchor.range.blockId), ['text']);
});

test('B03 checks identity, offsets and actual slices before exact or block reveal', () => {  const source = '😀 {++同文++}\r\n😀 {++同文++}';
  const latest = snapshot(block('p', source));
  const [first, second] = indexDocument(latest).items;
  const exact = { mapRange: (_, range) => ({ blockId: 'host-p', from: range.start, to: range.end }) };
  assert.deepEqual(resolveAnchor(first.anchor, latest, exact), { kind: 'exact', blockId: 'host-p', from: 3, to: 11 });
  assert.deepEqual(resolveAnchor(second.anchor, latest, exact), { kind: 'exact', blockId: 'host-p', from: 16, to: 24 });
  assert.deepEqual(resolveAnchor(second.anchor, latest, { mapRange: () => ({ blockId: 'host-p' }) }),
    { kind: 'block', blockId: 'host-p' });
  assert.equal(resolveAnchor(second.anchor, { ...latest, revision: 2 }, exact).reason, 'stale');
  assert.equal(resolveAnchor(second.anchor, { ...latest, documentSession: 2 }, exact).reason, 'stale');
  assert.equal(resolveAnchor(second.anchor, snapshot(block('p', source), block('p', source)), exact).reason, 'ambiguous-block');
  assert.equal(resolveAnchor(second.anchor, snapshot(block('p', source.replaceAll('同文', '改动'))), exact).reason, 'source-mismatch');
  assert.equal(resolveAnchor(second.anchor, latest).reason, 'unverified');
});

test('entryKey is stable across comment type change and distinct for duplicates', () => {
  // Type change: NOTE -> ASK keeps the same entryKey (body/type excluded).
  const note = index(block('p', '{==锚==}{>>Hui|NOTE: 正文<<}')).items[0];
  const ask = index(block('p', '{==锚==}{>>Hui|ASK: 正文<<}')).items[0];
  assert.equal(note.entryKey, ask.entryKey);
  assert.match(note.entryKey, /^item:/);
  // rc-ID threads key by id, stable regardless of body/type.
  const threaded = index(block('p', '{==锚==}{>>rc-a1b2c3|Hui|2026-10-02|NOTE: 甲<<}')).items[0];
  assert.equal(threaded.entryKey, 'thread:rc-a1b2c3');
  // Two identical standalone comments stay distinct.
  const dup = index(block('p', '{>>Hui|NOTE: 同<<} {>>Hui|NOTE: 同<<}'));
  assert.notEqual(dup.items[0].entryKey, dup.items[1].entryKey);
});

test('duplicate semantic keys number as base, #1, #2 and remain unique across blocks', () => {
  // The occurrence counter replaced an O(n^2) scan; the assigned sequence must
  // stay exactly base, base#1, base#2 so drafts keep rebinding to the same card.
  const triple = index(block('p', '{>>Hui|NOTE: 同<<} {>>Hui|NOTE: 同<<} {>>Hui|NOTE: 同<<}')).items;
  assert.equal(triple.length, 3);
  assert.match(triple[0].entryKey, /^item:/);
  assert.equal(triple[0].entryKey.slice(-2).includes('#'), false);
  assert.equal(triple[1].entryKey, triple[0].entryKey + '#1');
  assert.equal(triple[2].entryKey, triple[0].entryKey + '#2');
  assert.equal(new Set(triple.map(item => item.entryKey)).size, 3);
  // A different block never reuses another block's counter.
  const two = index(block('a', '{>>Hui|NOTE: 同<<}'), block('b', '{>>Hui|NOTE: 同<<}')).items;
  assert.notEqual(two[0].entryKey, two[1].entryKey);
});

test('groupThreads merges only adjacent comments sharing an rc-ID', () => {
  // Same rc-ID, directly adjacent -> first + replies in one thread.
  const threaded = index(block('p',
    '{==锚==}{>>rc-a1b2c3|Hui|2026-10-02|NOTE: 首条<<}{>>rc-a1b2c3|Hui|2026-10-02|REPLY: 回复一<<}'));
  const card = threaded.items[0];
  assert.equal(card.kind, 'comment');
  assert.equal(card.threads.length, 1);
  assert.equal(card.threads[0].first.body, '首条');
  assert.deepEqual(card.threads[0].replies.map(r => r.body), ['回复一']);

  // Different rc-IDs stay separate threads.
  const two = index(block('p',
    '{==锚==}{>>rc-a1b2c3|A|2026-10-02|NOTE: 甲<<}{>>rc-b7c8d9|B|2026-10-02|NOTE: 乙<<}'));
  assert.equal(two.items[0].threads.length, 2);

  // Adjacent comments without rc-IDs must NOT be guessed as replies.
  const plain = index(block('p', '{>>评论甲<<}{>>评论乙<<}'));
  assert.equal(plain.items[0].threads.length, 2);
  assert.equal(plain.items[0].threads[0].replies.length, 0);
  assert.equal(plain.items[0].threads[1].replies.length, 0);
});

test('FR-04: only horizontal gaps connect replies to a root', () => {
  const head = '{>>rc-a1b2c3|A|2026-10-02|NOTE: 首条<<}';
  const reply = '{>>rc-a1b2c3|A|2026-10-02|REPLY: 回复<<}';
  const valid = index(block('p', `${head} \t ${reply}`));
  assert.equal(valid.items.length, 1);
  assert.equal(valid.items[0].threads[0].replies[0].body, '回复');
  assert.deepEqual(valid.diagnostics, []);

  for (const gap of ['\n', '正文']) {
    const detached = index(block('p', head + gap + reply));
    assert.deepEqual(detached.items.map(item => item.threadInvalid), [false, true]);
    assert.deepEqual(detached.diagnostics.map(d => d.reason), ['orphan-reply']);
  }
  const acrossBlocks = index(block('p', head), block('q', reply));
  assert.deepEqual(acrossBlocks.items.map(item => item.threadInvalid), [false, true]);
  assert.deepEqual(acrossBlocks.diagnostics.map(d => d.reason), ['orphan-reply']);

  const repeatedRoot = index(block('p', head + head + reply));
  assert.equal(repeatedRoot.items[0].threads.length, 2);
  assert.deepEqual(repeatedRoot.diagnostics.map(d => d.reason), ['duplicate-root', 'duplicate-root']);
});

test('thread diagnostic marking stays scoped to the offending card in one block', () => {
  // Diagnostics are matched through per-block buckets; a healthy card that
  // shares a block with an invalid one must keep its write actions.
  const orphan = '{>>rc-a1b2c3|A|2026-10-02|REPLY: 孤儿<<}';
  const healthy = '{>>rc-b1c2d3|B|2026-10-02|NOTE: 正常<<}';
  const mixed = index(block('p', `${orphan} ${healthy}`));
  assert.equal(mixed.items.length, 2);
  assert.equal(mixed.items[0].threadInvalid, true);
  assert.equal(mixed.items[1].threadInvalid, false);
  assert.deepEqual(mixed.diagnostics.map(d => d.reason), ['orphan-reply']);
});

test('handled comments keep their rc-ID, body and thread grouping', () => {  // `~~payload~~` marks a handled comment; it must not change parsing semantics.
  const handled = index(block('p',
    '{==锚==}{>>~~rc-a1b2c3|Hui|2026-10-02|NOTE: 首条~~<<}{>>~~rc-a1b2c3|Hui|2026-10-02|REPLY: 回复一~~<<}'));
  assert.deepEqual(handled.diagnostics, []);
  assert.equal(handled.items.length, 1);
  const thread = handled.items[0].threads[0];
  assert.equal(thread.first.rcId, 'rc-a1b2c3');
  assert.equal(thread.first.body, '首条');
  assert.equal(thread.first.reviewWrapped, true);
  assert.equal(thread.replies.length, 1);
  assert.equal(thread.replies[0].body, '回复一');
  // entryKey stays keyed by the rc-ID even when handled.
  assert.equal(handled.items[0].entryKey, 'thread:rc-a1b2c3');
});

test('non-comment handled markers are flagged reviewWrapped', () => {
  const open = ['{++新++}', '{--旧--}', '{==锚==}'];
  const handled = ['~~{++新++}~~', '~~{--旧--}~~', '~~{==锚==}~~'];
  for (const source of open) {
    assert.equal(index(block('p', source)).items[0].reviewWrapped, false, source);
  }
  for (const source of handled) {
    const item = index(block('p', source)).items[0];
    assert.equal(item.reviewWrapped, true, source);
    assert.deepEqual(index(block('p', source)).diagnostics, []);
  }
  // A wrapped markup is a single item, not two.
  assert.equal(index(block('p', '~~{++新++}~~')).items.length, 1);
});

test('FR-03: each item carries the nearest preceding heading as its section', () => {
  const blocks = [
    { blockId: 'h1', kind: 'heading', source: '# 第一章' },
    { blockId: 'p1', kind: 'paragraph', source: '{++新增++}' },
    { blockId: 'h2', kind: 'heading', source: '## 第二章' },
    { blockId: 'p2', kind: 'paragraph', source: '{--删除--} 后' },
    { blockId: 'p3', kind: 'paragraph', source: '{==仍属第二章==}' },
  ];
  const result = indexDocument({ documentSession: 1, revision: 1, blocks });
  assert.deepEqual(result.items.map(i => [i.viewNumber, i.kind, i.section]), [
    [1, 'addition', '第一章'],
    [2, 'deletion', '第二章'],
    [3, 'highlight', '第二章'],
  ]);
  // Section does not affect identity or numbering.
  assert.notEqual(result.items[0].entryKey, result.items[1].entryKey);
});

test('FR-04: invalid thread shapes emit THREAD_INVALID', () => {
  const two = (a, b) => indexDocument({
    documentSession: 1, revision: 1,
    blocks: [{ blockId: 'b', kind: 'paragraph', source: a }, { blockId: 'c', kind: 'paragraph', source: b }],
  });
  // Duplicate root inside one block.
  const dup = index(block('p', '{>>rc-a1b2c3|A|2026-10-02|NOTE: 甲<<} {>>rc-a1b2c3|B|2026-10-02|NOTE: 乙<<}'));
  assert.deepEqual(dup.diagnostics.map(d => [d.code, d.reason]),
    [['THREAD_INVALID', 'duplicate-root'], ['THREAD_INVALID', 'duplicate-root']]);
  // Same root used as a root in two different blocks.
  const cross = two('{>>rc-a1b2c3|A|2026-10-02|NOTE: 甲<<}', '{>>rc-a1b2c3|B|2026-10-02|NOTE: 乙<<}');
  assert.deepEqual(cross.diagnostics.map(d => d.reason), ['cross-block', 'cross-block']);
  // A REPLY with no root is an orphan.
  const orphan = index(block('p', '{>>rc-a1b2c3|A|2026-10-02|REPLY: 孤儿<<}'));
  assert.deepEqual(orphan.diagnostics.map(d => [d.code, d.reason]), [['THREAD_INVALID', 'orphan-reply']]);
  // A healthy single-root thread emits nothing.
  const healthy = index(block('p',
    '{==锚==}{>>rc-a1b2c3|A|2026-10-02|NOTE: 首条<<}{>>rc-a1b2c3|A|2026-10-02|REPLY: 回复<<}'));
  assert.deepEqual(healthy.diagnostics, []);
  // Affected cards are flagged so the panel hides their write actions.
  assert.equal(dup.items[0].threadInvalid, true);
  assert.equal(dup.items[1].threadInvalid, true);
  assert.equal(cross.items[0].threadInvalid, true);
  assert.equal(orphan.items[0].threadInvalid, true);
  assert.equal(healthy.items[0].threadInvalid, false);
});

test('B01: excluded regions and malformed markers never become items', () => {
  // Excluded regions produce no item and no diagnostic (they are plain text).
  const excluded = ['`{++行内代码++}`', '```\n{++围栏++}\n```', '<!-- {++注释++} -->',
    '[链接](https://x.test/{++目标++})', '\\{++转义++}'];
  for (const source of excluded) {
    const result = index(block('p', source));
    assert.equal(result.items.length, 0, 'no item for ' + source);
    assert.deepEqual(result.diagnostics, [], 'no diagnostic for ' + source);
  }
  // Contract-defined INVALID_MARKER triggers.
  for (const source of ['{++未闭合', '{>>未闭合评论', '{++甲{--乙--}++}', '{~~旧新~~}',
    '{~~甲~>乙~>丙~~}']) {
    const result = index(block('p', source));
    assert.equal(result.items.length, 0, 'no item for ' + source);
    assert.deepEqual(result.diagnostics.map(d => d.code), ['INVALID_MARKER'], source);
  }
  // A marker crossing a block boundary is invalid, never an item.
  const crossed = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [
      { blockId: 'a', kind: 'paragraph', source: '{++前半' },
      { blockId: 'b', kind: 'paragraph', source: '后半++}' },
    ],
  });
  assert.equal(crossed.items.length, 0);
  assert.deepEqual(crossed.diagnostics.map(d => d.code), ['INVALID_MARKER']);
  // Scanning resumes after a bad marker and still finds the later valid one.
  const recovered = index(block('p', '{++未闭合 {++好++}'));
  assert.equal(recovered.items.length, 1);
  assert.equal(recovered.items[0].newText, '好');
});

test('B03: CRLF, duplicate text, CJK and emoji keep offsets and identity', () => {
  const lf = '第一行 {++新增++}\n第二行 {--删除--}\n';
  const crlf = '第一行 {++新增++}\r\n第二行 {--删除--}\r\n';
  const slices = source => {
    const result = index(block('p', source));
    return result.items.map(item => source.slice(item.anchor.range.start, item.anchor.range.end));
  };
  assert.deepEqual(slices(lf), slices(crlf), 'CRLF and LF index the same slices');
  // Identical additions in one block stay distinct.
  const dup = index(block('p', '重复 {++甲++} 重复 {++甲++}'));
  assert.equal(dup.items.length, 2);
  assert.notEqual(dup.items[0].entryKey, dup.items[1].entryKey);
  // Emoji before the marker does not shift the range.
  const emoji = '😀 {++表情++} 中文';
  const emojiIndex = index(block('p', emoji));
  const range = emojiIndex.items[0].anchor.range;
  assert.equal(emoji.slice(range.start, range.end), '{++表情++}');
});
