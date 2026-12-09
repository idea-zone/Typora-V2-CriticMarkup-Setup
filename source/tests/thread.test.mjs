import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAnchoredCommentMarkup,
  buildStandaloneCommentMarkup,
  buildThreadMarkupWithReply,
  buildThreadWithNewBody,
  rewriteIndexedComment,
  buildThreadWithEditedReply,
  markThreadHandled,
  parseCommentMeta,
  splitThreadRaw,
  validateThreadAppend,
  validateThreadRewrite,
  escapeComment,
  unescapeComment,
  newThreadId,
  newMessageId,
} from '../src/extension/views/thread.js';

import { indexDocument } from '../src/extension/views/review-index.js';

test('reclassifies one nested or legacy reply while preserving its identity and raw neighbors', () => {
  for (const [separator, kind] of [['|', 'paragraph'], ['\\|', 'table_cell']]) {
    const comment = fields => `{>>${fields.join(separator)}<<}`;
    const root = comment(['rc-thread', 'Ada', '', 'NOTE[mid=m-root]: 原文']);
    const legacy = comment(['rc-thread', 'Bo', '', 'REPLY: 旧回复']);
    const nested = comment(['rc-thread', '陈', '20261208 10:21', 'REPLY[mid=m-child;to=m-root;kind=NOTE]:  A\\|B']);
    const source = root + legacy + nested;
    const [first, second] = indexedThread(source, kind).threads[0].replies;
    const options = { inTable: kind === 'table_cell' };
    assert.equal(rewriteIndexedComment(nested, second, 'REPLY', second.body, { ...options, replyCategory: 'ASK' }),
      nested.replace('kind=NOTE', 'kind=ASK'));
    const updated = rewriteIndexedComment(legacy, first, 'REPLY', '新|回复', { ...options, replyCategory: 'PRAISE', messageId: 'm-legacy' });
    const refreshed = indexedThread(root + updated + nested, kind).threads[0];
    assert.deepEqual(refreshed.replies.map(reply => [reply.body, reply.messageId, reply.replyTo, reply.replyCategory]),
      [['新|回复', 'm-legacy', undefined, 'PRAISE'], ['A|B', 'm-child', 'm-root', 'NOTE']]);
    assert.equal(rewriteIndexedComment(legacy, first, 'REPLY', first.body, { ...options, replyCategory: 'PRAISE' }), null);
    assert.equal(rewriteIndexedComment(nested, second, 'REPLY', second.body, options), nested);
  }
});

function indexedThread(source, kind = 'paragraph') {
  return indexDocument({ documentSession: 1, revision: 1, blocks: [{ blockId: 'p', source, kind }] }).items[0];
}

test('review IDs use three cryptographic bytes and retry occupied codes', t => {
  const draws = [[0, 1, 2], [0, 1, 3], [255, 0, 1]];
  const random = t.mock.method(globalThis.crypto, 'getRandomValues', bytes => {
    assert.equal(bytes.length, 3);
    bytes.set(draws.shift() ?? [255, 0, 1]);
    return bytes;
  });
  const threadIds = new Set(['rc-000102']);
  assert.equal(newThreadId(threadIds), 'rc-000103');
  assert(threadIds.has('rc-000103'));
  const messageIds = new Set();
  assert.equal(newMessageId(messageIds), 'm-ff0001');
  assert.throws(() => newMessageId(messageIds), /id-unavailable/u);
  assert.equal(random.mock.callCount(), 35);
});

test('indexed type and body edits preserve custom tags, blank author and table separators', () => {
  const raw = '{>>~~rc-ABC123\\|\\| 2026-10-02 \\|  CUSTOM :  原文\\|保留~~<<}';
  const comment = indexedThread(raw, 'table_cell').comments[0];
  assert.equal(comment.type, 'CUSTOM');
  assert.equal(rewriteIndexedComment(raw, comment, 'CUSTOM', '新|正文'), raw.replace('原文\\|保留', '新\\|正文'));
  assert.equal(rewriteIndexedComment(raw, comment, 'ASK', comment.body), raw.replace('CUSTOM', 'ASK'));
  assert.equal(rewriteIndexedComment(raw, comment, 'REPLY', comment.body), null);
  const legacy = '{==锚==}{>>Ada|NOTE: 首条<<}';
  assert.equal(indexedThread(legacy).entryKey, indexedThread(legacy.replace('NOTE', 'PRAISE')).entryKey);
});

test('table comment edits and replies preserve escaped separators, original messages and source ranges', () => {
  const inTable = { inTable: true };
  const head = String.raw`{>>Ada\|NOTE: 首条\|正文<<}`;
  const raw = `| 🌱${head} | 右侧 |`;
  const item = indexedThread(raw, 'table_row');
  const [first] = item.comments;
  assert.deepEqual([first.author, first.date, first.type, first.body], ['Ada', '', 'NOTE', '首条|正文']);
  assert.equal(first.range.start, '| 🌱'.length);
  assert.equal(raw.slice(first.range.start, first.range.end), head);

  const legacy = '{>>Ada|NOTE: 原文<<}';
  assert.equal(rewriteIndexedComment(legacy, indexedThread(legacy, 'table_cell').comments[0], 'NOTE', '修改|正文', inTable),
    String.raw`{>>Ada\|NOTE: 修改\|正文<<}`);
  const plain = String.raw`{>>普通\|正文，不含元数据<<}`;
  const plainItem = indexedThread(plain, 'table_cell').comments[0];
  assert.equal(plainItem.body, '普通|正文，不含元数据');
  const plainEdit = rewriteIndexedComment(plain, plainItem, '', '修改|正文\n第二行', inTable);
  assert.equal(indexedThread(plainEdit, 'table_cell').comments[0].body, '修改|正文\n第二行');

  const reference = { targetIndex: 0, targetId: 'm-root', messageId: 'm-reply', replyCategory: 'ASK' };
  const body = String.raw`A\|B` + '\nC';
  const added = buildThreadMarkupWithReply(head, 'Bob', body, { ...inTable, id: 'rc-test', commentTime: false, reference });
  const upgraded = String.raw`{>>rc-test\|Ada\|\|NOTE[mid=m-root]: 首条\|正文<<}`;
  assert.equal(added, upgraded + String.raw`{>>rc-test\|Bob\|\|REPLY[mid=m-reply;to=m-root;kind=ASK]: A\\\|B\nC<<}`);
  assert(validateThreadAppend(head, added, body, reference, inTable).ok);
  const extra = buildThreadMarkupWithReply(added, 'Bob', '第二条|回复', { ...inTable, commentTime: false });
  assert(extra.startsWith(added));
  assert(validateThreadAppend(added, extra, '第二条|回复', undefined, inTable).ok);
  const [reply] = indexedThread(extra, 'table_cell').threads[0].replies;
  const replyRaw = extra.slice(reply.range.start, reply.range.end);
  const edited = extra.slice(0, reply.range.start) + rewriteIndexedComment(replyRaw, reply, reply.type, '改|回复', inTable) +
    extra.slice(reply.range.end);
  assert(edited.startsWith(upgraded));
  assert(edited.endsWith(String.raw`{>>rc-test\|Bob\|\|REPLY: 第二条\|回复<<}`));
  const { replies } = indexedThread(`| ${edited} | 右侧 |`, 'table_row').threads[0];
  assert.deepEqual(replies.map(reply => [reply.body, reply.replyTo, reply.replyCategory]),
    [['改|回复', 'm-root', 'ASK'], ['第二条|回复', undefined, undefined]]);
});

test('linked replies preserve stable identifiers through editing and stay in the same thread', () => {
  const raw = '{>>A|ASK: 原批注<<}';
  const reference = { targetIndex: 0, targetId: 'm-first', messageId: 'm-second', replyCategory: 'EDIT' };
  const linked = buildThreadMarkupWithReply(raw, 'B', '回复', { id: 'rc-link', commentTime: false, reference });
  assert.equal(linked, '{>>rc-link|A||ASK[mid=m-first]: 原批注<<}{>>rc-link|B||REPLY[mid=m-second;to=m-first;kind=EDIT]: 回复<<}');
  assert(validateThreadAppend(raw, linked, '回复', reference).ok);
  const edited = buildThreadWithEditedReply(linked, 0, '修改后');
  assert(validateThreadRewrite(linked, edited, 1, '修改后').ok);
  const { first, replies } = indexedThread(edited.replaceAll('|', '\\|'), 'table_cell').threads[0];
  assert.equal(first.messageId, 'm-first');
  assert.equal(replies[0].replyTo, first.messageId);
  assert.equal(replies[0].messageId, 'm-second');
  assert.equal(replies[0].type, 'REPLY');
  assert.equal(replies[0].replyCategory, 'EDIT');
  assert(!validateThreadRewrite(linked, edited.replace('kind=EDIT', 'kind=NOTE'), 1, '修改后').ok);
  const unescapedFirst = indexedThread(linked).threads[0].first;
  const firstRaw = linked.slice(0, unescapedFirst.range.end);
  assert.equal(rewriteIndexedComment(firstRaw, unescapedFirst, 'NOTE', '原批注'), firstRaw.replace('ASK[mid=', 'NOTE[mid='));
});

test('rewriting a native comment adds only an explicitly selected type', () => {
  const raw = String.raw`{>>~~保留 | 原文\n路径~~<<}`;
  const comment = indexedThread(raw).comments[0];
  assert.equal(rewriteIndexedComment(raw, comment, '', comment.body), raw);
  assert.equal(rewriteIndexedComment(raw, comment, '', '新正文'), '{>>~~新正文~~<<}');
  assert.equal(rewriteIndexedComment(raw, comment, 'REPLY', comment.body), null);
  const promoted = rewriteIndexedComment(raw, comment, 'NOTE', comment.body);
  assert.equal(promoted, String.raw`{>>~~NOTE: 保留 \| 原文\\n路径~~<<}`);
  const edited = indexedThread(promoted).comments[0];
  assert.deepEqual([edited.format, edited.type, edited.author, edited.date, edited.body, edited.reviewWrapped],
    ['native', 'NOTE', undefined, undefined, comment.body, true]);
  assert.equal(rewriteIndexedComment(promoted, edited, 'ASK', edited.body), promoted.replace('NOTE', 'ASK'));

  const plain = '{>>保留 | 原文<<}';
  const message = indexedThread(plain).comments[0];
  assert.equal(rewriteIndexedComment(plain, message, 'EDIT', message.body), '{>>EDIT: 保留 | 原文<<}');
});

const when = new Date(2026, 10, 24, 11, 22, 33);

test('reply edits and appends preserve the spaces and tabs already in the thread', () => {
  const head = '{>>rc-a1b2c3|A|2026-10-02|NOTE: 首条<<}';
  const raw = `${head} \t {>>rc-a1b2c3|A|2026-10-02|REPLY: 回复<<}`;
  assert.equal(buildThreadWithEditedReply(raw, 0, '新正文'), raw.replace('回复', '新正文'));
  assert.equal(buildThreadWithNewBody(raw, 'NOTE', '新首条'), raw.replace('首条', '新首条'));
  const appended = buildThreadMarkupWithReply(raw, 'B', '追加', { now: when });
  assert.ok(appended.startsWith(raw + '{>>'));
  assert.equal(splitThreadRaw(appended).blocks.at(-1).body, '追加');
});

test('escape/unescape is symmetric for pipes, newlines and backslashes', () => {
  for (const raw of ['a|b', 'line1\nline2', 'c:\\path', 'mix|\\\nend']) {
    assert.equal(unescapeComment(escapeComment(raw)), raw);
  }
  assert.equal(escapeComment('a|b'), 'a\\|b');
  assert.equal(escapeComment('x\ny'), 'x\\ny');
});

test('parseCommentMeta keeps empty author slot from shifting date into author', () => {
  const empty = parseCommentMeta('rc-e1f2a3||2026-10-02|NOTE: 正文');
  assert.equal(empty.rcId, 'rc-e1f2a3');
  assert.equal(empty.author, '');
  assert.equal(empty.date, '2026-10-02');
  assert.equal(empty.type, 'NOTE');
  assert.equal(empty.body, '正文');
  const native = parseCommentMeta('纯正文');
  assert.deepEqual([native.rcId, native.author, native.date, native.type, native.body],
    [null, null, null, 'NOTE', '纯正文']);
});

test('selection-anchored comment starts without rc-ID, standalone starts with one', () => {
  const anchored = buildAnchoredCommentMarkup('甲', '审阅人', 'NOTE', '正文', { now: when, commentTime: true });
  assert.equal(anchored, '{==甲==}{>>审阅人|20261124 11:22|NOTE: 正文<<}');
  assert.equal(splitThreadRaw(anchored).blocks[0].rcId, null);
  const standalone = buildStandaloneCommentMarkup('审阅人', 'NOTE', { id: 'rc-a1b2c3', now: when, commentTime: true, body: '正文' });
  assert.equal(standalone, '{>>rc-a1b2c3|审阅人|20261124 11:22|NOTE: 正文<<}');
  assert.equal(splitThreadRaw(standalone).blocks[0].rcId, 'rc-a1b2c3');
});

test('commentTime=false keeps empty date slot only when an rc-ID is present', () => {
  const standalone = buildStandaloneCommentMarkup('王', 'ASK', { id: 'rc-b7c8d9', now: when, commentTime: false, body: 'A' });
  assert.equal(standalone, '{>>rc-b7c8d9|王||ASK: A<<}');
  const anchored = buildAnchoredCommentMarkup('甲', '王', 'ASK', 'A', { now: when, commentTime: false });
  assert.equal(anchored, '{==甲==}{>>王|ASK: A<<}');
});

test('first reply lazily upgrades anchored comment to a shared rc-ID', () => {
  const original = '{==锚==}{>>审阅人|NOTE: 首条<<}';
  const upgraded = buildThreadMarkupWithReply(original, '审阅人', '回复一', { now: when, id: 'rc-f1e2d3' });
  assert.equal(upgraded,
    '{==锚==}{>>rc-f1e2d3|审阅人||NOTE: 首条<<}{>>rc-f1e2d3|审阅人|20261124 11:22|REPLY: 回复一<<}');
  const thread = splitThreadRaw(upgraded);
  assert.equal(thread.blocks.length, 2);
  assert.equal(thread.blocks[0].rcId, 'rc-f1e2d3');
  assert.equal(thread.blocks[1].rcId, 'rc-f1e2d3');
  assert.equal(thread.blocks[1].type, 'REPLY');
  assert.ok(validateThreadAppend(original, upgraded, '回复一').ok);
  const custom = buildThreadMarkupWithReply(original, '审阅人', '回复一', {
    now: when, id: 'rc-f1e2d3', commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss',
  });
  assert.equal(splitThreadRaw(custom).blocks[1].date, '24/11/2026 11:22:33');
  assert.ok(validateThreadAppend(original, custom, '回复一').ok);
});

test('lazy reply preserves author and date absence and original dated head spelling', () => {
  const heads = [
    [String.raw`~~原文 | 字面\n~~`, String.raw`~~rc-f1e2d3|||NOTE: 原文 \| 字面\\n~~`],
    ['ASK: 原文', 'rc-f1e2d3|||ASK: 原文'],
    [' Hui | 2026-10-02 | NOTE: 原文', 'rc-f1e2d3| Hui | 2026-10-02 | NOTE: 原文'],
    ['Hui|2026-10-02T02:01:00.000Z|NOTE: 原文', 'rc-f1e2d3|Hui|2026-10-02T02:01:00.000Z|NOTE: 原文'],
    ['Hui|20261002 02:01|NOTE: 原文', 'rc-f1e2d3|Hui|20261002 02:01|NOTE: 原文'],
    [String.raw`Hui\|20261002 02:01\|NOTE: 原文`, String.raw`rc-f1e2d3\|Hui\|20261002 02:01\|NOTE: 原文`],
  ];
  for (const [payload, expectedHead] of heads) {
    const original = `{==锚==}{>>${payload}<<}`;
    const upgraded = buildThreadMarkupWithReply(original, 'Ada', '回复', { id: 'rc-f1e2d3', now: when });
    assert.equal(upgraded, `{==锚==}{>>${expectedHead}<<}{>>rc-f1e2d3|Ada|20261124 11:22|REPLY: 回复<<}`);
    assert.deepEqual(validateThreadAppend(original, upgraded, '回复'), { ok: true });
    const [{ first, replies }] = indexedThread(upgraded).threads;
    const [before] = indexedThread(original).comments;
    assert.deepEqual([first.author, first.date, first.body], [before.author ?? '', before.date ?? '', before.body]);
    assert.deepEqual(replies.map(({ author, date }) => [author, date]), [['Ada', '20261124 11:22']]);
  }
});

test('append validation rejects synthesized head metadata and a non-reply tail', () => {
  const original = '{>>原文<<}';
  const appended = buildThreadMarkupWithReply(original, 'Ada', '回复', { id: 'rc-f1e2d3', now: when });
  assert.deepEqual(validateThreadAppend(original, appended.replace('|||NOTE:', `|Ada|${when.toISOString()}|NOTE:`), '回复'),
    { ok: false, reason: 'metadata' });
  assert.deepEqual(validateThreadAppend(original, appended.replace('|REPLY:', '|NOTE:'), '回复'),
    { ok: false, reason: 'metadata' });
});

test('first reply with time disabled creates empty date slots and edits preserve them', () => {
  const original = '{>>Hui|NOTE: 首条<<}';
  const upgraded = buildThreadMarkupWithReply(original, 'Ada', '回复', { id: 'rc-f1e2d3', commentTime: false });
  assert.equal(upgraded, '{>>rc-f1e2d3|Hui||NOTE: 首条<<}{>>rc-f1e2d3|Ada||REPLY: 回复<<}');
  const emptyAuthor = upgraded.replace('|Ada||', '|||');
  const edited = buildThreadWithEditedReply(emptyAuthor, 0, '修订');
  assert.equal(edited, emptyAuthor.replace('回复', '修订'));
  assert.equal(splitThreadRaw(edited).blocks[1].date, '');
});

test('second reply reuses the existing rc-ID and appends exactly one message', () => {
  const original = '{==锚==}{>>rc-a1b2c3|审阅人|2026-10-02|NOTE: 首条<<}{>>rc-a1b2c3|审阅人|2026-10-02|REPLY: 回复一<<}';
  const next = buildThreadMarkupWithReply(original, '审阅人', '回复二', { now: when });
  const thread = splitThreadRaw(next);
  assert.equal(thread.blocks.length, 3);
  assert.deepEqual(thread.blocks.map(b => b.rcId), ['rc-a1b2c3', 'rc-a1b2c3', 'rc-a1b2c3']);
  assert.equal(thread.blocks[2].body, '回复二');
  assert.ok(validateThreadAppend(original, next, '回复二').ok);
});

test('editing the first comment keeps replies and raw payload intact', () => {
  const original = '{==锚==}{>>rc-a1b2c3|Hui|2026-10-02|NOTE: 旧正文<<}{>>rc-a1b2c3|Ada|2026-10-03|REPLY: 回复一<<}';
  const edited = buildThreadWithNewBody(original, 'ASK', '新正文', { fallbackAuthor: '审阅人' });
  const thread = splitThreadRaw(edited);
  assert.equal(thread.blocks[0].body, '新正文');
  assert.equal(thread.blocks[0].type, 'ASK');
  assert.equal(thread.blocks[0].rcId, 'rc-a1b2c3');
  assert.equal(thread.blocks[1].author, 'Ada');
  assert.equal(thread.blocks[1].body, '回复一');
  assert.ok(validateThreadRewrite(original, edited, 0, '新正文').ok);
});

test('editing one reply keeps the first comment and other replies byte-for-byte', () => {
  const original = '{==锚==}{>>rc-a1b2c3|Hui|2026-10-02|NOTE: 首条<<}{>>rc-a1b2c3|Ada|2026-10-03|REPLY: 回复一<<}{>>rc-a1b2c3|Bo|2026-10-04|REPLY: 回复二<<}';
  const edited = buildThreadWithEditedReply(original, 1, '回复二改', { fallbackAuthor: '审阅人' });
  const thread = splitThreadRaw(edited);
  assert.equal(thread.blocks[1].body, '回复一');
  assert.equal(thread.blocks[2].body, '回复二改');
  assert.ok(validateThreadRewrite(original, edited, 2, '回复二改').ok);
});

test('markThreadHandled wraps the whole payload and is idempotent', () => {
  const raw = '{>>rc-a1b2c3|Hui|2026-10-02|NOTE: 正文<<}';
  const once = markThreadHandled(raw);
  assert.equal(once, '{>>~~rc-a1b2c3|Hui|2026-10-02|NOTE: 正文~~<<}');
  assert.equal(markThreadHandled(once), once);
  assert.equal(splitThreadRaw(once).blocks[0].reviewWrapped, true);
  assert.equal(splitThreadRaw(once).blocks[0].body, '正文');
});

test('validateThreadRewrite rejects changes to unrelated blocks', () => {
  const original = '{>>rc-a1b2c3|A|2026-10-02|NOTE: 一<<}{>>rc-a1b2c3|B|2026-10-03|REPLY: 二<<}';
  const tampered = '{>>rc-a1b2c3|A|2026-10-02|NOTE: 一<<}{>>rc-a1b2c3|Z|2026-10-03|REPLY: 二<<}';
  assert.equal(validateThreadRewrite(original, tampered, 0, '一').ok, false);
  assert.equal(validateThreadRewrite(original, tampered, 0, '一').reason, 'metadata');
});
