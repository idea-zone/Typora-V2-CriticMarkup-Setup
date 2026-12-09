import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesApprovalFilter, matchesReviewSearch, projectApprovalCards, reviewSearchTerms } from '../src/extension/views/panel-query.js';
import { indexDocument } from '../src/extension/views/review-index.js';
import { commentDisplayGroups, panelReplyBranches } from '../src/extension/views/panel-thread.js';

const index = (...sources) => indexDocument({ documentSession: 1, revision: 1, blocks: sources.map((source, offset) => ({
  blockId: `p${offset}`, kind: 'paragraph', source,
})) });

const shown = (items, filter) => projectApprovalCards(items, filter).filter(card => matchesApprovalFilter(card, filter));

test('highlight with comments is labeled as a comment and appears under both filters', () => {
  const { items } = index('{==锚点==}{>>紧邻批注<<}{>>另一批注<<} {==独立高亮==} {>>独立批注<<}');
  const labels = filter => shown(items, filter).map(({ item }) => item.kind);
  assert.deepEqual(labels('all'), ['comment', 'highlight', 'comment']);
  assert.deepEqual(labels('highlight'), ['comment', 'highlight']);
  assert.deepEqual(labels('comment'), ['comment', 'comment']);
  assert.deepEqual(labels('revision'), []);
  assert.equal(items[0].anchorText, '锚点');
  assert.deepEqual(commentDisplayGroups(items[0], { groupAdjacentThreads: true }), [{ indexes: [0, 1], highlight: true }]);
});

test('the first adjacent thread appears with each revision without changing source targets or numbers', () => {
  const add = '{++新增++}';
  const del = '{--旧版--}';
  const replace = '{~~旧~>新~~}';
  const first = '{>>rc-adj|Ada||NOTE[mid=m-a]: 甲<<}{>>rc-adj|Bo||REPLY[mid=m-b;to=m-a;kind=PRAISE]: 明确回复<<}';
  const { items } = index(`${add}${first}{>>乙<<} ${del}{>>丙<<} ${replace}{>>丁<<} ${add} {>>隔开<<} ${del}`,
    '{>>异块<<} ~~{++已完成++}~~{>>已完成旁的批注<<}');
  const all = shown(items, 'all');
  assert.deepEqual(all.map(({ item }) => item.kind), ['addition', 'comment', 'deletion', 'substitution', 'addition',
    'comment', 'deletion', 'comment', 'comment']);
  for (const [card, sourceOffset] of [[all[0], 0], [all[2], 2], [all[3], 4]]) {
    assert.equal(card.item, items[sourceOffset]);
    assert.deepEqual(card.attached, { item: items[sourceOffset + 1], threadIndex: 0 });
  }
  assert.equal(all[0].item.viewNumber, 1);
  assert.equal(all[0].attached.item.viewNumber, 2);
  assert.equal(all[0].attached.item.threads[0].replies[0].body, '明确回复');
  assert.equal(all[1].item, all[0].attached.item);
  assert.deepEqual(all[1].threads, [1]);
  for (const card of all.slice(4)) assert.equal(card.attached, undefined);
  assert.deepEqual(shown(items, 'comment').map(({ item }) => item.viewNumber), [1, 2, 3, 5, 8, 10, 11]);
  assert.deepEqual(shown(items, 'revision').map(({ item }) => item.kind), ['addition', 'deletion', 'substitution', 'addition', 'deletion']);
  assert.deepEqual(shown(items, 'handled').map(({ item }) => item.newText), ['已完成']);
  assert.equal(items[1].threads.length, 2);
});

test('revision attachment requires equal offsets and a shared block', () => {
  const { items } = index('{++加++}', ' '.repeat('{++加++}'.length) + '{>>批注<<}');
  assert.equal(items[0].anchor.range.end, items[1].anchor.range.start);
  assert.deepEqual(shown(items, 'all').map(({ attached }) => attached), [undefined, undefined]);
});

test('approval search combines metadata, type aliases, attached content and handled visibility', () => {
  const { items } = index('# 合同', '{~~USD~>人民币~~}{>>rc-term|李四||ASK[mid=m-a]: 请核对<<}' +
    '{>>rc-term|Ada||REPLY[mid=m-b;to=m-a;kind=PRAISE]: 确认<<}{>>后续评论<<} ~~{>>NOTE: 归档信息<<}~~');
  const card = shown(items, 'all')[0];
  const query = (projection, text, scope = 'all') => matchesReviewSearch(projection, reviewSearchTerms(text), scope);
  for (const text of [' 合同 李四 praise ', 'usd 人民币', '替换 提问', 'replaced 批注', '修订 回复 赞赏', 'Ada 确认']) assert(query(card, text), text);
  for (const text of ['合同 找不到', '归档信息', '后续评论']) assert(!query(card, text), text);
  assert(query(card, '  '));
  const [handled] = shown(items, 'handled');
  assert(query(handled, '已处理 NOTE 归档信息', 'handled'));
  assert(!query(handled, '李四', 'handled'));
});

test('approval shows linked replies under the parent and keeps edit source indexes', () => {
  const first = { messageId: 'm-root' };
  const replies = [
    { messageId: 'm-1', replyTo: 'm-root' }, {},
    { messageId: 'm-3', replyTo: 'm-1' }, { replyTo: 'm-5' },
    { messageId: 'm-5', replyTo: 'm-3' }, { replyTo: 'm-5' },
    { messageId: 'm-dup' }, { messageId: 'm-dup' }, { replyTo: 'm-dup' },
  ];
  const ordered = panelReplyBranches(first, replies);
  assert.deepEqual(ordered.map(row => row.replyIndex), [0, 2, 4, 5, 1, 3, 6, 7, 8]);
  assert.deepEqual(ordered.map(row => row.depth), [0, 1, 2, 3, 0, 0, 0, 0, 0]);
  assert.deepEqual(ordered.map(row => row.parent), [0, 1, 3, 5, null, null, null, null, null]);
  assert(ordered.every(row => row.reply === replies[row.replyIndex]));
});
