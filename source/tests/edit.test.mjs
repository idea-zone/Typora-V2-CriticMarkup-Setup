import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSelection, makeEdit } from '../src/extension/views/edit.js';
import { uniqueOwner } from '../src/extension/background.js';
import { inspect, perform } from '../src/extension/main.js';
import { digest } from '../src/extension/views/requests.js';
import { resolveCapabilities } from '../src/extension/views/commands.js';

// Writes are gated (ADR-011): tests must opt in explicitly, exactly as a
// build probe would before a gate is declared available.
const OPEN = resolveCapabilities({
  'G-WRITE': 'available', 'G-BULK': 'available', 'G-CLIP': 'available', 'G-FIELD': 'available',
});

const p = (text, type = 'paragraph') => [{ id: 'p', type, text }];
const point = (offset, blockId = 'p') => ({ blockId, offset });
const select = (text, a, b) => ({ anchor: point(a), focus: point(b), markdown: text.slice(Math.min(a,b), Math.max(a,b)) });
const target = (s, a, b, action, type) => captureSelection(p(s,type), select(s,a,b), action);
const live = () => true;

test('all wrappers retain the selected markdown including reverse selection and UTF-16 offsets', () => {
  const s = '🌱 **粗体**！';
  for (const [action, delim] of [['addition','++'],['deletion','--'],['highlight','==']]) {
    const t = target(s,9,3,action);
    assert.equal(makeEdit(t,action).after, '🌱 {' + delim + '**粗体**' + delim + '}！');
  }
  assert.equal(makeEdit(target(s,3,9,'substitution'),'substitution','乙').after, '🌱 {~~**粗体**~>乙~~}！');
});

test('anchored and standalone comments round-trip with configured metadata and cell escaping', () => {
  const when = new Date(2026, 10, 24, 11, 22, 33);
  // ADR-007: selection-anchored comment starts WITHOUT an rc-ID; first reply upgrades.
  assert.equal(makeEdit(target('甲',0,1,'comment'),'comment','正文',{},when,'a').after,
    '{==甲==}{>>审阅人|20261124 11:22|NOTE: 正文<<}');
  // Anchorless (caret) comment IS created with an rc-ID immediately.
  assert.equal(makeEdit(target('甲',1,1,'comment'),'comment','正文',{},when,'a').after,
    '甲{>>rc-a|审阅人|20261124 11:22|NOTE: 正文<<}');
  assert.equal(makeEdit(target('甲',0,1,'comment','table_cell'),'comment','正文',{},when,'a').after,
    String.raw`{==甲==}{>>审阅人\|20261124 11:22\|NOTE: 正文<<}`);
  assert.equal(makeEdit(target('甲',0,1,'comment','table_cell'),'comment','正文',
    { commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss' },when,'a').after,
    String.raw`{==甲==}{>>审阅人\|24/11/2026 11:22:33\|NOTE: 正文<<}`);
  assert.equal(makeEdit(target('甲',1,1,'comment','table_cell'),'comment','A|B',
    {commentAuthor:'王',commentType:'ASK',commentTime:false},when,'b').after,
    '甲{>>rc-b\\|王\\|\\|ASK: A\\|B<<}');
  const row = String.raw`| 🌱A\|B | 邻格 |`;
  const start = row.indexOf('🌱');
  const end = row.indexOf(' |');
  const body = String.raw`原有\|和裸|` + '\r\n换行';
  const { after } = makeEdit(target(row, end, start, 'comment', 'table_row'), 'comment', body,
    { commentAuthor: 'Ada', commentTime: false });
  assert.equal(after, String.raw`| {==🌱A\|B==}{>>Ada\|NOTE: 原有\\\|和裸\|\n换行<<} | 邻格 |`);
  assert.throws(() => target(row, start, row.indexOf('邻格') + 2, 'comment', 'table_row'), /excluded/);
});

test('standalone comments avoid IDs already used in another document block', t => {
  const blocks = [...p('甲'), { id: 'q', type: 'paragraph', text: '{>>rc-000000|A||NOTE: 旧批注<<}' }];
  const picked = captureSelection(blocks, select('甲', 1, 1), 'comment');
  let attempt = 0;
  t.mock.method(globalThis.crypto, 'getRandomValues', bytes => {
    bytes.fill(0);
    bytes[2] = attempt++;
    return bytes;
  });
  const { markup } = makeEdit(picked, 'comment', '正文', { commentTime: false });
  assert.equal(markup, '{>>rc-000001|审阅人||NOTE: 正文<<}');
});

test('unsupported selection boundaries, nested marks and ambiguous replacement are rejected', () => {
  assert.throws(() => target('abc',1,1,'addition'), /select/);
  assert.throws(() => target('abc',0,2,'comment','fences'), /excluded/);
  assert.throws(() => target('a ' + '\x60code\x60',3,5,'addition'), /excluded/);
  assert.throws(() => target('{++已标记++}',3,5,'highlight'), /nested/);
  assert.throws(() => captureSelection(p('a'), {anchor:point(0),focus:point(1,'q')}, 'deletion'), /cross/);
  assert.throws(() => makeEdit(target('x',0,1,'substitution'),'substitution','x~>y'), /syntax/);
});

test('each window must answer and exactly one must own the document', () => {
  const windows = ['a','b'];
  assert.equal(uniqueOwner(windows,new Map([['a',true]])),null);
  assert.equal(uniqueOwner(windows,new Map([['a',true],['b',true]])),null);
  assert.equal(uniqueOwner(windows,new Map([['a',false],['b',true]])),'b');
});

function host(input) {
  const state = { text: '甲乙甲', calls: [] };
  const api = {
    document: { getBlocks: async () => p(state.text), info: async () => ({name:'test'}) },
    editor: {
      getSelection: async () => select(state.text,2,3),
      replaceRange(range, markup) {
        state.calls.push(range);
        if (!state.readOnly) state.text = state.text.slice(0,range.anchor.offset) + markup + state.text.slice(range.focus.offset);
      },
    },
    settings: { get: () => ({}) }, ui: { input: () => input(state) },
  };
  return { api, state };
}
test('replacement uses the selected occurrence once, catches stale edits and a read-only no-op', async () => {
  for (const code of ['done', 'cancel', 'stale', 'write-not-observed']) {
    const { api, state } = host(s => {
      if (code === 'stale') s.text = '乙乙甲';
      return code === 'cancel' ? null : '丙';
    });
    state.readOnly = code === 'write-not-observed';
    const capture = await inspect(api, { first: 'p', action: 'substitution' }, OPEN);
    assert.equal(await perform(api, capture, live, api.ui.input, OPEN), code);
    assert.equal(state.calls.length, ['done', 'write-not-observed'].includes(code) ? 1 : 0);
    if (code === 'done') assert.equal(state.text,'甲乙{~~甲~>丙~~}');
  }
});

test('single-block writes tolerate missing source elsewhere and reject a source-less target', async () => {
  const { api, state } = host();
  const missing = { id: 'missing', type: 'paragraph', text: null };
  api.document.getBlocks = async () => [...p(state.text), missing];
  const request = { first: 'p', action: 'addition' };
  const capture = await inspect(api, request, OPEN);
  assert.equal(await perform(api, capture, live, null, OPEN), 'done');
  assert.equal(state.text, '甲乙{++甲++}');
  const point = { blockId: missing.id, offset: 0 };
  api.editor.getSelection = async () => ({ anchor: point, focus: point, markdown: '' });
  assert.deepEqual(await inspect(api, { ...request, action: 'comment' }, OPEN), { code: 'excluded' });
  assert.equal(state.calls.length, 1);
});

test('paragraph location rechecks the current source after an edit in the same block', async () => {
  const { api, state } = host();
  const req = { action:'locate',first:'p',blockId:'p',start:2,end:3,hash:await digest('甲') };
  const capture = await inspect(api,req,OPEN);
  assert.equal(capture.code,'block');
  state.text = '甲乙丙';
  assert.equal(await perform(api, capture, live, null, OPEN), 'stale');
});

test('the selected range is written by the Worker when the view lacks its edit SDK', async () => {
  const { api, state } = host();
  const capture = await inspect(api, { first: 'p', action: 'substitution' }, OPEN);
  const result = await perform(api, capture, live, () => '丙', OPEN, () => {
    assert.fail('an unsupported view must not be asked to edit');
  });
  assert.equal(result, 'done');
  assert.equal(state.text, '甲乙{~~甲~>丙~~}');
  assert.deepEqual(state.calls, [{ anchor: point(2), focus: point(3) }]);
});
