import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptAll,
  cleanTextAll,
  projectAccepted,
  rejectAll,
  resolveTokenEdit,
  stripToken,
  validateEdits,
  ResolutionError,
} from '../src/extension/views/resolution.js';

import { indexDocument } from '../src/extension/views/review-index.js';
import { tokensFromItems } from '../src/extension/views/tokens.js';

function parseTokens(source) {
  const index = indexDocument({ documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }] });
  return tokensFromItems(source, index.items);
}

test('accept/reject defaults to modify mode', () => {
  const cases = [
    ['{++新增++}', '新增', ''],
    ['{--减少--}', '', '减少'],
    ['{==高亮==}', '高亮', '高亮'],
    ['{~~旧~>新~~}', '新', '旧'],
  ];
  for (const [source, accepted, rejected] of cases) {
    const [token] = parseTokens(source);
    for (const [decision, text] of [['accept', accepted], ['reject', rejected]]) {
      assert.deepEqual(resolveTokenEdit(token, decision),
        { from: 0, to: source.length, text, expected: source });
    }
  }
});

test('accepting or rejecting handled revisions leaves them unchanged', () => {
  const source = '~~{++新增++}~~ ~~{--减少--}~~ ~~{==高亮==}~~';
  const tokens = parseTokens(source);
  assert.deepEqual(tokens.map(token => token.type), ['addition', 'deletion', 'highlight']);
  assert.equal(acceptAll(source, tokens), source);
  assert.equal(rejectAll(source, tokens), source);
});

test('resolving an already handled comment leaves it unchanged', () => {
  const source = '锚~~{>>评论<<}~~';
  const [token] = parseTokens(source);
  assert.equal(token.type, 'comment');
  assert.equal(resolveTokenEdit(token, 'resolve', 'mark').text, token.raw);
});

test('acceptAll in mark mode preserves discarded text and is idempotent on re-run', () => {
  const source = '{++新++} {--旧--} {~~左~>右~~} {==锚==}';
  const once = acceptAll(source, parseTokens(source), 'mark');
  assert.equal(once, '新 ~~{--旧--}~~ ~~{--左--}~~右 锚');
  assert.equal(acceptAll(once, parseTokens(once), 'mark'), once);
});

test('applyEdits rejects overlapping or mismatched ranges', () => {
  assert.throws(() => validateEdits('abc', [{ from: 0, to: 2, expected: 'zz', text: '' }]), ResolutionError);
  assert.throws(() => validateEdits('abcd', [
    { from: 0, to: 3, expected: 'abc', text: '' },
    { from: 1, to: 4, expected: 'bcd', text: '' },
  ]), ResolutionError);
});

test('Strip keeps addition text, drops deletion, keeps substitution new side', () => {
  assert.equal(stripToken({ type: 'addition', from: 0, to: 7, raw: '{++新++}', text: '新' }).text, '新');
  assert.equal(stripToken({ type: 'deletion', from: 0, to: 7, raw: '{--旧--}', text: '旧' }).text, '');
  assert.equal(stripToken({ type: 'substitution', from: 0, to: 11, raw: '{~~旧~>新~~}', oldText: '旧', newText: '新' }).text, '新');
  assert.equal(stripToken({ type: 'highlight', from: 0, to: 7, raw: '{==高==}', text: '高' }).text, '高');
});

test('Clean Text projects traditional accept-all plain text without touching source', () => {
  const source = '保留A {++新增++} {--删除--} {~~旧~>新~~} {==高亮==} {==锚==}{>>评论<<}';
  assert.equal(cleanTextAll(source, parseTokens(source)), '保留A 新增  新 高亮 锚');
});

test('Accepted View projection keeps segments and never mutates source', () => {
  const source = 'A {++新++} B {--旧--} C';
  const tokens = [
    { type: 'addition', from: 2, to: 9, raw: '{++新++}', text: '新' },
    { type: 'deletion', from: 12, to: 19, raw: '{--旧--}', text: '旧' },
  ];
  const before = source;
  const view = projectAccepted(source, tokens);
  assert.equal(source, before);
  const kinds = view.segments.map(s => s.kind);
  assert.deepEqual(kinds, ['text', 'inserted', 'text', 'removed', 'text']);
  assert.equal(view.segments.filter(s => s.kind === 'inserted').length, 1);
  assert.equal(view.stats.deletions, 1);
});
