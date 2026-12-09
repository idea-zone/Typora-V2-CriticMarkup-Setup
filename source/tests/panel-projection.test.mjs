import assert from 'node:assert/strict';
import test from 'node:test';
import { indexDocument } from '../src/extension/views/review-index.js';
import { tokensFromItems } from '../src/extension/views/tokens.js';
import { cleanTextAll, projectAccepted, projectReviewDocument } from '../src/extension/views/resolution.js';

function project(blocks) {
  const index = indexDocument({ documentSession: 1, revision: 1, blocks });
  return projectReviewDocument(index, blocks);
}

test('projectAccepted returns cleanText equal to cleanTextAll (FR-11)', () => {
  const source = '甲 {++新增++} {--删除--} {~~旧~>新~~} {==高亮==}';
  const index = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }],
  });
  const tokens = tokensFromItems(source, index.items);
  const proj = projectAccepted(source, tokens);
  // The panel copies proj.cleanText, so it must never be undefined.
  assert.equal(typeof proj.cleanText, 'string');
  assert.equal(proj.cleanText, cleanTextAll(source, tokens));
  assert.equal(proj.cleanText, '甲 新增  新 高亮');
  assert.equal(proj.stats.deletions, 1);
});

test('projectAccepted sorts once and preserves Clean Text for unsorted tokens', () => {
  const source = '甲 {++新++} {--旧--}';
  const index = indexDocument({
    documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }],
  });
  const tokens = tokensFromItems(source, index.items).reverse();
  const projected = projectAccepted(source, tokens);
  assert.equal(projected.cleanText, '甲 新 ');
  assert.equal(projected.cleanText, cleanTextAll(source, tokens));
});

test('panel projection: segments, stats and clean text agree; source untouched', () => {
  const source = '保留A {++新增++} {--删除--} {~~旧~>新~~} {==高亮==} {==锚==}{>>评论<<}';
  const before = source;
  const result = project([{ blockId: 'p', kind: 'paragraph', source }]);
  assert.equal(source, before, 'source must not change');
  assert.equal(result.stats.deletions, 1);
  assert.equal(result.stats.comments, 1);
  assert.equal(result.cleanText, '保留A 新增  新 高亮 锚');
  const kinds = result.segments.map(x => x.kind);
  for (const kind of ['text', 'inserted', 'removed', 'replaced', 'highlight']) {
    assert.ok(kinds.includes(kind), kind + ' segment missing');
  }
});

test('projection with no marks returns the plain text unchanged', () => {
  const result = project([{ blockId: 'p', kind: 'paragraph', source: '无标记正文' }]);
  assert.equal(result.cleanText, '无标记正文');
  assert.equal(result.stats.deletions, 0);
  assert.deepEqual(result.segments.map(s => s.kind), ['text']);
});

test('document projection preserves block boundaries and avoids repeated container text', () => {
  const result = project([
    { blockId: 'p', kind: 'paragraph', source: '首段 {++新增++}\r\n' },
    { blockId: 'list', kind: 'list', source: '- 列表正文' },
    { blockId: 'leaf', parent: 'list', kind: 'paragraph', source: '列表正文' },
    { blockId: 'end', kind: 'paragraph', source: '末段' },
  ]);
  const expected = '首段 新增\r\n列表正文\n末段';
  assert.equal(result.cleanText, expected);
  assert.equal(result.segments.map(segment => segment.text).join(''), expected);
});

test('projection drops handled revisions and keeps read-only footnotes', () => {
  const source = '前 ~~{++新增++}~~ ~~{--删除--}~~ ~~{==高亮==}~~ ==锚==[^note] 后';
  const result = project([
    { blockId: 'p', kind: 'paragraph', source },
    { blockId: 'd', kind: 'paragraph', source: '[^note]: 可补充来源' },
  ]);
  const expected = '前    ==锚==[^note] 后\n[^note]: 可补充来源';
  assert.equal(result.cleanText, expected);
  assert.ok(result.segments.every(segment => segment.kind === 'text'));
  assert.equal(result.segments.map(segment => segment.text).join(''), expected);
});
