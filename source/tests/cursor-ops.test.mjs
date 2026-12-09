import assert from 'node:assert/strict';
import test from 'node:test';
import { planCursorOp } from '../src/extension/views/transaction.js';
import { indexDocument } from '../src/extension/views/review-index.js';

const parseIndex = source => indexDocument({ documentSession: 1, revision: 1,
  blocks: [{ blockId: 'p', kind: 'paragraph', source }] });

const src = 'A {++新增++} B {--删除--} C {~~旧~>新~~} D {==高亮==} E';
const index = {
  items: [
    { kind: 'addition', anchor: { range: { blockId: 'p', start: src.indexOf('{++新增++}'), end: src.indexOf('{++新增++}') + 8 } }, newText: '新增', comments: [] },
    { kind: 'deletion', anchor: { range: { blockId: 'p', start: src.indexOf('{--删除--}'), end: src.indexOf('{--删除--}') + 8 } }, oldText: '删除', comments: [] },
    { kind: 'substitution', anchor: { range: { blockId: 'p', start: src.indexOf('{~~旧~>新~~}'), end: src.indexOf('{~~旧~>新~~}') + 11 } }, oldText: '旧', newText: '新', comments: [] },
    { kind: 'highlight', anchor: { range: { blockId: 'p', start: src.indexOf('{==高亮==}'), end: src.indexOf('{==高亮==}') + 8 } }, anchorText: '高亮', comments: [] },
  ],
};

const at = needle => src.indexOf(needle) + 1;

test('cursor accept on addition keeps text and removes markup', () => {
  const r = planCursorOp(src, index, at('{++新增++}'), 'accept');
  assert.equal(r.code, 'range');
  assert.equal(r.req.text, '新增');
  assert.equal(r.req.expected, '{++新增++}');
});

test('cursor reject on deletion keeps text', () => {
  const r = planCursorOp(src, index, at('{--删除--}'), 'reject');
  assert.equal(r.code, 'range');
  assert.equal(r.req.text, '删除');
});

test('cursor strip on substitution keeps the new side only', () => {
  const r = planCursorOp(src, index, at('{~~旧~>新~~}'), 'strip');
  assert.equal(r.code, 'range');
  assert.equal(r.req.text, '新');
});

test('cursor accept and reject skip handled items, while Strip consumes the wrapper', () => {
  const handled = '~~{++新++}~~';
  const hIndex = parseIndex(handled);
  for (const decision of ['accept', 'reject']) {
    assert.deepEqual(planCursorOp(handled, hIndex, 4, decision), { code: 'already-handled' });
  }
  assert.deepEqual(planCursorOp(handled, hIndex, 4, 'strip'), {
    code: 'range', req: { blockId: 'p', start: 0, end: handled.length, expected: handled, text: '新' },
  });
});

test('cursor strip on a comment removes only the target comment, keeping the anchor', () => {
  const source = '{==锚==}{>>rc-a1b2c3|A||NOTE: 首条<<}{>>rc-a1b2c3|A||REPLY: 回复<<}';
  const first = source.indexOf('{>>');
  const second = source.indexOf('{>>', first + 1);
  const cIndex = parseIndex(source);
  // Head comment has a reply -> removing it would orphan that reply.
  const head = planCursorOp(source, cIndex, first + 2, 'strip');
  assert.equal(head.code, 'orphan');
  // The last reply can be stripped; the head remains.
  const reply = planCursorOp(source, cIndex, second + 2, 'strip');
  assert.equal(reply.code, 'range');
  assert.equal(reply.req.text, '');
  assert.equal(reply.req.expected, source.slice(second));
});

test('Strip uses independent half-open ranges for an anchor and adjacent replies', () => {
  const anchor = '{==锚==}';
  const head = '{>>rc-a1b2c3|Ada||NOTE: 首条<<}';
  const reply = '{>>rc-a1b2c3|Ada||REPLY: 回复<<}';
  const source = anchor + head + reply;
  const indexed = indexDocument({ documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }] });
  const apply = offset => {
    const result = planCursorOp(source, indexed, offset, 'strip');
    assert.equal(result.code, 'range');
    const { start, end, text } = result.req;
    return source.slice(0, start) + text + source.slice(end);
  };
  assert.equal(apply(2), '锚' + head + reply);
  assert.equal(planCursorOp(source, indexed, anchor.length, 'strip').code, 'orphan');
  assert.equal(apply(anchor.length + head.length), anchor + head);
  assert.equal(planCursorOp(source, indexed, source.length, 'strip').code, 'caret');
});

test('Worker rechecks that Strip will not orphan replies added after inspection', async () => {
  const { applyRangeReplace, inspect } = await import('../src/extension/main.js');
  const head = '{>>rc-a1b2c3|Ada||NOTE: 首条<<}';
  let text = '{==锚==}' + head;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    editor: {
      getSelection: async () => ({ focus: { blockId: 'p', offset: text.indexOf(head) } }),
      replaceRange: async () => assert.fail('Strip must not orphan a newly added reply'),
    },
  };
  const captured = await inspect(api, { first: 'p', action: 'cursor-op', op: 'strip' }, { 'G-WRITE': 'available' });
  assert.equal(captured.code, 'range');
  text += '{>>rc-a1b2c3|Ada||REPLY: 新回复<<}';
  assert.equal(await applyRangeReplace(api, captured.req), 'orphan');
});

test('cursor accept and reject only act on revisions', () => {
  assert.equal(planCursorOp(src, index, 0, 'accept').code, 'caret');
  assert.equal(planCursorOp(src, index, src.length + 5, 'accept').code, 'caret');
  const first = '{>>x<<}';
  const second = '{>>y<<}';
  const source = `{==锚==}${first}${second}`;
  for (const decision of ['accept', 'reject']) {
    for (const markup of [source, '{==独立高亮==}', first]) {
      const indexed = parseIndex(markup);
      const offsets = [3, ...indexed.items.flatMap(item => item.comments.map(comment => comment.range.start + 3))];
      for (const offset of offsets) assert.equal(planCursorOp(markup, indexed, offset, decision, 'mark').code, 'unsupported');
    }
  }
  const partial = `{==锚==}~~${first}~~${second}`;
  assert.equal(planCursorOp(partial, parseIndex(partial), partial.indexOf(first) + 3, 'reject', 'modify').code,
    'unsupported');
});

test('Worker preserves a comment whose root ID is duplicated in another block', async () => {
  const { applyRangeReplace, inspect } = await import('../src/extension/main.js');
  const { digest } = await import('../src/extension/views/requests.js');
  const text = '{>>rc-a1b2c3|A|2026-10-02|NOTE: first<<}';
  let firstBlock = 'plain';
  const api = {
    document: { getBlocks: async () => [
      { id: 'a', type: 'paragraph', text: firstBlock },
      { id: 'b', type: 'paragraph', text },
    ] },
    editor: {
      getSelection: async () => ({ focus: { blockId: 'b', offset: 4 } }),
      replaceRange: async () => assert.fail('read-only comment must not be written'),
    },
  };
  const gates = { 'G-WRITE': 'available' };
  const strip = { first: 'a', action: 'cursor-op', op: 'strip' };
  const captured = await inspect(api, strip, gates);
  assert.equal(captured.code, 'range');
  firstBlock = text;
  assert.equal(await applyRangeReplace(api, captured.req), 'invalid-thread');
  assert.deepEqual(await inspect(api, strip, gates), { code: 'invalid-thread' });
  assert.deepEqual(await inspect(api, {
    first: 'a', action: 'thread-replace', blockId: 'b', start: 0, end: text.length,
    expected: text, hash: await digest(text), text: '',
  }, gates), { code: 'invalid-thread' });
});

test('Worker refuses cursor Strip on a named-attribute comment', async () => {
  const { inspect } = await import('../src/extension/main.js');
  const api = {
    document: { getBlocks: async () => [
      { id: 'p', type: 'paragraph', text: '{author="Ada">>只读<<}' },
    ] },
    editor: { getSelection: async () => ({ focus: { blockId: 'p', offset: 16 } }) },
  };
  assert.deepEqual(await inspect(api, { first: 'p', action: 'cursor-op', op: 'strip' },
    { 'G-WRITE': 'available' }), { code: 'unsupported' });
});

test('inspect cursor-op resolves to a range request for the unit under the caret', async () => {
  const { inspect } = await import('../src/extension/main.js');
  const text = '前 {++新++} 后';
  const caret = text.indexOf('{++新++}') + 1;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    editor: { getSelection: async () => ({ focus: { blockId: 'p', offset: caret }, anchor: { blockId: 'p', offset: caret } }) },
  };
  const captured = await inspect(api, { first: 'p', action: 'cursor-op', op: 'accept' }, { 'G-WRITE': 'available' });
  assert.equal(captured.code, 'range');
  assert.equal(captured.req.text, '新');
  assert.equal(captured.req.expected, '{++新++}');
});
