import assert from 'node:assert/strict';
import test from 'node:test';
import { indexDocument } from '../src/extension/views/review-index.js';
import { tokensFromItems, itemsByBlock } from '../src/extension/views/tokens.js';
import { planBulkAccept } from '../src/extension/views/transaction.js';
import { cleanTextAll } from '../src/extension/views/resolution.js';

const indexOf = source => indexDocument({
  documentSession: 1, revision: 1, blocks: [{ blockId: 'p', kind: 'paragraph', source }],
});

test('tokensFromItems maps all five kinds with correct ranges', () => {
  const source = '{++新++} {--旧--} {~~左~>右~~} {==锚==} {>>评论<<}';
  const tokens = tokensFromItems(source, indexOf(source).items);
  assert.deepEqual(tokens.map(t => t.type), ['addition', 'deletion', 'substitution', 'highlight', 'comment']);
  for (const token of tokens) {
    assert.equal(source.slice(token.from, token.to), token.raw);
  }
  assert.equal(tokens[2].oldText, '左');
  assert.equal(tokens[2].newText, '右');
  assert.equal(tokens[4].anchorText, '');
});

test('an anchored comment token spans anchor through last message', () => {
  const source = '前 {==锚==}{>>Hui|NOTE: 评论<<} 后';
  const tokens = tokensFromItems(source, indexOf(source).items);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].type, 'comment');
  // Anchor starts at 2; the comment block ends before " 后".
  assert.equal(tokens[0].from, 2);
  assert.equal(source.slice(tokens[0].from, tokens[0].to), '{==锚==}{>>Hui|NOTE: 评论<<}');
  const plan = planBulkAccept(source, tokens, 'mark');
  assert.equal(plan.count, 0);
  assert.equal(plan.intended, source);
  // Clean Text keeps the anchor text and drops the comment.
  assert.equal(cleanTextAll(source, tokens), '前 锚 后');
});

test('tokensFromItems flags both outer-strike and legacy handled comments', () => {
  for (const source of ['锚~~{>>Hui|NOTE: 评论<<}~~', '{==锚==}{>>~~Hui|NOTE: 评论~~<<}']) {
    const tokens = tokensFromItems(source, indexOf(source).items);
    assert.equal(tokens[0].reviewWrapped, true);
    const plan = planBulkAccept(source, tokens, 'mark');
    assert.equal(plan.count, 0);
    assert.equal(plan.intended, source);
  }
});

test('Clean Text removes the entire handled addition', () => {
  const source = '前 ~~{++已处理新增++}~~ 后';
  const tokens = tokensFromItems(source, indexOf(source).items);
  assert.equal(tokens[0].reviewWrapped, true);
  const shell = '~~{++已处理新增++}~~';
  assert.equal(tokens[0].outerFrom, source.indexOf(shell));
  assert.equal(tokens[0].outerTo, source.indexOf(shell) + shell.length);
  assert.equal(source.slice(tokens[0].outerFrom, tokens[0].outerTo), shell);
  assert.equal(cleanTextAll(source, tokens), '前  后');
});

test('footnote comments stay read-only (never a write/clean token)', () => {
  // B02: a native highlight tied to a footnote definition is read-only and
  // must keep its source structure exactly (`==锚==[^label]`).
  const source = '甲 ==锚==[^note] 乙';
  const index = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [
      { blockId: 'p', kind: 'paragraph', source },
      { blockId: 'd', kind: 'paragraph', source: '[^note]: 可补充来源' },
    ],
  });
  const comment = index.items.find(i => i.kind === 'comment');
  assert.equal(comment.comments[0].format, 'footnote');
  const tokens = tokensFromItems(source, index.items);
  assert.deepEqual(tokens, []);
  assert.equal(cleanTextAll(source, tokens), source);
});

test('itemsByBlock groups items per block id', () => {
  const index = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [
      { blockId: 'a', kind: 'paragraph', source: '{++一++}' },
      { blockId: 'b', kind: 'paragraph', source: '{--二--} {++三++}' },
    ],
  });
  const byBlock = itemsByBlock(index);
  assert.equal(byBlock.get('a').length, 1);
  assert.equal(byBlock.get('b').length, 2);
});
