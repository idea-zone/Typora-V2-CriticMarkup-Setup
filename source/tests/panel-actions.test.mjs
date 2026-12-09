import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { applyRangeReplace, inspect, perform, gateOpen, requiredGate } from '../src/extension/main.js';
import { digest, panelRequest } from '../src/extension/views/requests.js';
import { itemOps, acceptAllPrompt, commandPanelAction, itemToken, copyGuard, rebindCommentDraft } from '../src/extension/views/panel-ops.js';
import { resolveTokenEdit } from '../src/extension/views/resolution.js';
import { CAPABILITY_KEY, operationEnabled, clipboardResult } from '../src/extension/views/commands.js';
import { indexDocument } from '../src/extension/views/review-index.js';
import { normalizeBlocks } from '../src/extension/views/snapshot.js';
import { BULK_RECOVERY_KEY } from '../src/extension/views/transaction.js';

const viewsDir = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src/extension/views');
const panelSource = readFileSync(join(viewsDir, 'panel.js'), 'utf8');
const panelHtml = readFileSync(join(viewsDir, 'index.html'), 'utf8');

test('panel requests discard late input and result after the page becomes inactive', async () => {
  for (const phase of ['input', 'result']) {
    let current = true;
    const writes = [];
    const removed = [];
    const view = {
      postMessage: async () => {},
      storage: {
        set: async (key, value) => writes.push({ key, value }),
        get: async () => {
          current = false;
          return { phase, code: 'done', expires: Date.now() + 1000 };
        },
        remove: async key => removed.push(key),
      },
    };
    const result = await panelRequest(view, 'p', { action: 'comment' }, () => current, () => {
      assert.fail('late input must not open a new dialog');
    });
    assert.equal(result, 'stale');
    assert.equal(writes.length, 1);
    assert.deepEqual(removed, [writes[0].key]);
  }
});

test('actual panel omits Accepted View and cancels bulk confirmation on a document update', async () => {
  class ElementStub extends EventTarget {
    children = [];
    dataset = {};
    style = { setProperty() {} };
    setAttribute(name, value) { this[name] = value; }
    toggleAttribute(name, enabled) { if (enabled) this[name] = ''; else delete this[name]; }
    append(...children) {
      for (const child of children) child.parent = this;
      this.children.push(...children);
    }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
    prepend(...children) { this.children.unshift(...children); }
    replaceChildren(...children) { this.children = children; }
    querySelector() { return new ElementStub(); }
    querySelectorAll() { return []; }
    focus() {}
    getBoundingClientRect() { return { left: 10, top: 10, right: 90, bottom: 90 }; }
    reportValidity() { return !!this.value?.trim(); }
    showModal() { this.open = true; }
    close(value) {
      if (!this.open) return;
      this.open = false;
      this.returnValue = value;
      this.dispatchEvent(new Event('close'));
    }
  }
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new ElementStub());
    return elements.get(id);
  };
  let deliver;
  const requests = [];
  const resultCodes = { 'bulk-recovery': 'snapshot-removed', 'bulk-accept': 'snapshot-limit', locate: 'block' };
  const reveals = [];
  const recovery = { snapshotId: 'criticmarkup-bulk-recent', createdAt: '2026-12-01T00:00:00.000Z' };
  const page = new EventTarget();
  page.typora = { view: {
    onDocument(callback) { deliver = callback; return () => {}; },
    postMessage: async () => {},
    reveal: async target => { reveals.push(target); },
    storage: {
      get: async key => key === CAPABILITY_KEY
        ? { capabilities: { 'G-BULK': 'available', 'G-WRITE': 'available' } }
        : key === BULK_RECOVERY_KEY ? { recovery: [recovery], cleanupPending: 1 }
          : key.startsWith('review-op-') ? { phase: 'result', code: requests.at(-1)?.verifyCaret
            ? 'caret-located' : resultCodes[requests.at(-1)?.action],
            expires: Date.now() + 1000 } : undefined,
      set: async (_, request) => {
        if (request.action !== 'source-lines') requests.push(request);
      },
      remove: async () => {},
    },
  } };
  globalThis.window = page;
  globalThis.document = {
    getElementById: element,
    querySelectorAll: () => [],
    createElement: () => new ElementStub(),
    createDocumentFragment: () => new ElementStub(),
  };
  try {
    await import('../src/extension/views/panel.js');
    await new Promise(resolve => setImmediate(resolve));
    assert.doesNotMatch(panelHtml, /\bid="(?:toggle-accepted|accepted-view)"/u);
    assert.equal(elements.has('accepted-view'), false);
    assert.equal(elements.has('toggle-accepted'), false);
    assert.equal(element('bulk-recovery').hidden, false);
    assert.match(element('bulk-recovery').textContent, /criticmarkup-bulk-recent/u);
    assert.match(element('bulk-recovery').textContent, /等待重试清理/u);
    const [[, remove]] = element('bulk-recovery-items').children[0].children.map(row => row.children);
    const confirm = element('confirm-dialog');
    remove.dispatchEvent(new Event('click'));
    assert.equal(confirm.open, true);
    assert.equal(requests.length, 0);
    element('confirm-cancel').dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 0);
    remove.dispatchEvent(new Event('click'));
    element('confirm-ok').dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
    const [{ action, first, decision, snapshotId, createdAt }] = requests.splice(0);
    assert.deepEqual({ action, first, decision, snapshotId, createdAt },
      { action: 'bulk-recovery', first: null, decision: 'remove', ...recovery });
    assert.equal(element('edit-feedback').textContent, '已删除备份。');
    const send = text => deliver({ switched: true, blocks: [{ id: 'p', type: 'paragraph', text }] });
    send('{++原修订++}');
    assert.equal(element('accept-all').disabled, false);
    element('accept-all').dispatchEvent(new Event('click'));
    assert.equal(confirm.open, true);
    deliver({ switched: false, blocks: [{ id: 'p', type: 'paragraph', text: '{++新修订++}' }] });
    assert.equal(confirm.open, false);
    element('confirm-ok').dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, []);

    const head = '{>>rc-a1b2c3|Ada||NOTE: 首条<<}';
    const reply = '{>>rc-a1b2c3|Ada||REPLY: 回复<<}';
    send(head + reply);
    function find(node, className) {
      if (node.className === className) return node;
      for (const child of node.children) {
        const match = find(child, className);
        if (match) return match;
      }
    }
    const row = find(element('items'), 'thread-reply');
    assert.equal(row.tabIndex, 0);
    assert.equal(find(row, 'reply-locate'), undefined);
    row.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' }));
    const hash = await digest(reply);
    for (let i = 0; i < 50 && !find(row, 'location-feedback').textContent; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(requests.length, 2);
    const verification = requests.pop();
    assert.deepEqual(verification, { ...requests[0], expires: verification.expires, verifyCaret: true });
    assert.deepEqual([requests[0].action, requests[0].start, requests[0].end, requests[0].hash],
      ['locate', head.length, head.length + reply.length, hash]);
    assert.deepEqual(reveals, [{ blockId: 'p', from: head.length, to: head.length }]);
    assert.equal(find(row, 'location-feedback').textContent, '已定位到原文');

    send('{++等候备份空间++}');
    const acceptAll = element('accept-all');
    acceptAll.dispatchEvent(new Event('click'));
    const pointer = (type, clientX, clientY) => confirm.dispatchEvent(Object.assign(new Event(type), { clientX, clientY }));
    pointer('pointerdown', 20, 20);
    pointer('click', 0, 0);
    assert.equal(confirm.open, true, 'dragging from dialog to backdrop must not cancel');
    pointer('pointerdown', 0, 0);
    pointer('click', 0, 0);
    assert.equal(confirm.returnValue, 'cancel');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 1);
    acceptAll.dispatchEvent(new Event('click'));
    confirm.dispatchEvent(new Event('cancel', { cancelable: true }));
    assert.equal(confirm.returnValue, 'cancel');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 1);
    acceptAll.dispatchEvent(new Event('click'));
    element('confirm-ok').dispatchEvent(new Event('click'));
    for (let i = 0; i < 50 && !element('edit-feedback').textContent; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(requests.at(-1).action, 'bulk-accept');
    assert.match(element('edit-feedback').textContent, /本地备份已达 5 份上限/u);
  } finally {
    page.dispatchEvent(new Event('pagehide'));
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('panel DOM contract: every referenced element id exists in index.html', () => {
  // A missing id means the panel silently loses a control or a status line.
  const referenced = [...panelSource.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]);
  const defined = new Set([...panelHtml.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const missing = [...new Set(referenced)].filter(id => !defined.has(id));
  assert.deepEqual(missing, []);
});

test('panel wiring: updateTools re-syncs the accept-all button after busy', () => {  // Regression guard: a completed action must not leave accept-all disabled.
  const fn = panelSource.match(/function updateTools\(\) \{([\s\S]*?)\n\}/);
  assert.ok(fn, 'updateTools must exist');
  assert.match(fn[1], /refreshAcceptAll\(\)/);
});

test('comment drafts never follow a duplicate, missing target or different document', () => {
  const comment = '{>>Ada|NOTE: 正文<<}';
  function parse(text, revision = 1, documentSession = 1) {
    const blocks = [{ id: 'p', type: 'paragraph', text }];
    return { blocks, index: indexDocument({ blocks: normalizeBlocks(blocks), documentSession, revision }) };
  }
  const original = parse(comment);
  const item = original.index.items[0];
  const moved = parse(`前文 ${comment}`, 2);
  assert.equal(rebindCommentDraft(item, original.blocks, moved.index, moved.blocks), moved.index.items[0]);
  for (const next of [parse(`${comment} ${comment}`, 2), parse('删除原评论', 2), parse(comment, 1, 2)]) {
    assert.equal(rebindCommentDraft(item, original.blocks, next.index, next.blocks), null);
  }
});

test('locate verifies both caret endpoints against the current marker', async () => {
  const text = '😀 {++新增++} 后文';
  const start = text.indexOf('{');
  const end = text.indexOf('}') + 1;
  const point = { blockId: 'p', offset: start };
  let selection = { anchor: point, focus: point };
  let source = text;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', text: source }] },
    editor: { getSelection: async () => selection },
  };
  const req = { first: 'p', action: 'locate', blockId: 'p', start, end,
    hash: await digest(text.slice(start, end)), verifyCaret: true };
  assert.equal((await inspect(api, req)).code, 'caret-located');
  selection = { anchor: { ...point, offset: end }, focus: point };
  assert.equal((await inspect(api, req)).code, 'caret-mismatch');
  selection = { anchor: point, focus: point };
  source = text.replace('新增', '高亮');
  assert.equal((await inspect(api, req)).code, 'stale');
});

function rangeHost(text, type = 'paragraph') {
  const state = { text, calls: [] };
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type, text: state.text }], info: async () => ({ path: 'fixture.md' }) },
    editor: {
      replaceRange(range, replacement) {
        state.calls.push(range);
        state.text = state.text.slice(0, range.anchor.offset) + replacement + state.text.slice(range.focus.offset);
      },
    },
  };
  return { api, state };
}

test('applyRangeReplace writes when expected and hash match, then re-reads', async () => {
  const { api, state } = rangeHost('甲乙甲');
  const req = { action: 'resolve', blockId: 'p', start: 1, end: 2, expected: '乙', text: '{~~乙~>丙~~}', hash: await digest('乙') };
  assert.equal(await applyRangeReplace(api, req), 'done');
  assert.equal(state.text, '甲{~~乙~>丙~~}甲');
  assert.equal(state.calls.length, 1);
});

test('applyRangeReplace confirms delayed writes and reports no-op without writing twice', async () => {
  const req = { action: 'resolve', blockId: 'p', start: 1, end: 2, expected: '乙', text: '丙' };
  for (const expected of ['done', 'write-not-observed']) {
    const { api, state } = rangeHost('甲乙甲');
    api.editor.replaceRange = () => state.calls.push('requested');
    api.document.getBlocks = async () => {
      if (expected === 'done' && state.calls.length && ++state.reads === 2) state.text = '甲丙甲';
      return [{ id: 'p', type: 'paragraph', text: state.text }];
    };
    state.reads = 0;
    assert.equal(await applyRangeReplace(api, req), expected);
    assert.equal(state.calls.length, 1);
  }
});

test('card writes through the view only after verifying the exact editor selection', async () => {
  const req = { action: 'resolve', viaView: true, blockId: 'p', start: 1, end: 2, expected: '乙', text: '丙' };
  for (const markdown of ['乙', '甲']) {
    const { api, state } = rangeHost('甲乙甲');
    const anchor = { blockId: 'p', offset: 1 };
    const focus = { blockId: 'p', offset: 2 };
    api.editor.getSelection = async () => ({ anchor, focus, markdown });
    const phases = [];
    const interact = async (phase, field, target, text) => {
      phases.push([phase, field]);
      assert.deepEqual(target, { block: { blockId: 'p', source: '甲乙甲' }, start: 1, end: 2 });
      if (phase === 'replace') {
        assert.equal(text, '丙');
        state.text = '甲丙甲';
      }
      return true;
    };
    const valid = markdown === req.expected;
    assert.equal(await applyRangeReplace(api, req, async () => true, interact), valid ? 'done' : 'stale');
    assert.deepEqual(phases, valid ? [['select', 'selected'], ['replace', 'applied']] : [['select', 'selected']]);
    assert.equal(state.calls.length, 0);
  }
});

test('a card type change inserts only the prefix inside its comment', async () => {
  const original = '{>>原始评论😀<<}';
  const { api, state } = rangeHost(original);
  const req = { action: 'thread-replace', viaView: true, blockId: 'p', start: 0, end: original.length,
    expected: original, commentBody: '原始评论😀', commentType: 'ASK' };
  const point = { blockId: 'p', offset: 3 };
  api.editor.getSelection = async () => ({ anchor: point, focus: point, markdown: '' });
  const code = await applyRangeReplace(api, req, async () => true, async (phase, _field, target, text) => {
    assert.equal(target.start, 3);
    assert.equal(target.end, 3);
    if (phase === 'replace') {
      assert.equal(text, 'ASK: ');
      state.text = original.slice(0, 3) + text + original.slice(3);
    }
    return true;
  });
  assert.equal(code, 'done');
  assert.equal(state.calls.length, 0);
});

test('the toolbar sends the selected comment type through a confirmed public view write', async () => {
  const source = '😀 选区 保留';
  const start = source.indexOf('选');
  const end = start + '选区'.length;
  for (const matches of [true, false]) {
    const { api, state } = rangeHost(source);
    const request = { first: 'p', action: 'comment', viaView: true };
    const gates = { 'G-WRITE': 'available' };
    api.settings = { get: () => ({ commentAuthor: 'Ada', commentType: 'NOTE', commentTime: false }) };
    let selection = { anchor: { blockId: 'p', offset: end }, focus: { blockId: 'p', offset: start }, markdown: '选区' };
    api.editor.getSelection = async () => selection;
    const captured = await inspect(api, request, gates);
    assert.equal(captured.target.text, '选区');
    const phases = [];
    const observe = async (phase, field, target, text) => {
      phases.push(phase);
      assert.deepEqual([target.start, target.end], [start, end]);
      if (phase === 'select') {
        assert.equal(field, 'selected');
        selection = { anchor: selection.focus, focus: selection.anchor, markdown: matches ? '选区' : '另一个选区' };
      } else {
        assert.equal(field, 'applied');
        state.text = source.slice(0, start) + text + source.slice(end);
      }
      return true;
    };
    const result = await perform(api, captured, () => true, async () => ({ body: '查阅|来源', type: 'ASK' }), gates, observe);
    assert.equal(result, matches ? 'done' : 'stale');
    assert.deepEqual(phases, matches ? ['select', 'replace'] : ['select']);
    assert.equal(state.text, matches ? String.raw`😀 {==选区==}{>>Ada|ASK: 查阅\|来源<<} 保留` : source);
    assert.equal(state.calls.length, 0);
  }
});

test('applyRangeReplace refuses a stale source without writing', async () => {
  const { api, state } = rangeHost('甲乙甲');
  const req = { action: 'resolve', blockId: 'p', start: 1, end: 2, expected: '丁', text: 'X', hash: await digest('丁') };
  assert.equal(await applyRangeReplace(api, req), 'stale');
  assert.equal(state.calls.length, 0);
  assert.equal(state.text, '甲乙甲');
});

test('inspect recognizes resolve/thread-replace only with matching expected', async () => {
  const { api } = rangeHost('甲乙甲');
  const good = { first: 'p', action: 'resolve', blockId: 'p', start: 1, end: 2, expected: '乙', text: 'X', hash: await digest('乙') };
  const open = { 'G-WRITE': 'available' };
  assert.equal((await inspect(api, good, open)).code, 'range');
  const bad = { ...good, expected: '丁', hash: await digest('丁') };
  assert.equal((await inspect(api, bad, open)).code, 'stale');
});

test('itemOps assigns accept and reject to revisions and keeps explicit comment deletion', () => {
  const comment = { kind: 'comment', viewNumber: 1, comments: [{ format: 'rc-pipe' }] };
  assert.deepEqual(itemOps(comment).map(o => o.id), ['comment-delete', 'comment-edit', 'comment-reply']);
  assert.deepEqual(itemOps({ ...comment, reviewWrapped: true }).map(o => o.id), ['comment-delete']);
  assert.deepEqual(itemOps({ kind: 'highlight' }).map(op => op.id), ['highlight-resolve', 'highlight-delete']);
  const change = { kind: 'substitution', viewNumber: 2, comments: [] };
  assert.deepEqual(itemOps(change).map(o => o.id), ['change-accept', 'change-reject']);
  const footnote = { kind: 'comment', viewNumber: 3, comments: [{ format: 'footnote' }] };
  assert.deepEqual(itemOps(footnote), []);
  const named = { kind: 'comment', viewNumber: 4, comments: [{ format: 'named-attributes' }] };
  assert.deepEqual(itemOps(named), []);
  // An invalid thread shape hides all write actions.
  const invalid = { kind: 'comment', viewNumber: 5, comments: [{ format: 'rc-pipe' }], threadInvalid: true };
  assert.deepEqual(itemOps(invalid), []);
});

function parseItem(source) {
  const index = indexDocument({ documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }] });
  const [item] = index.items;
  assert.ok(item);
  return item;
}

test('invalid comment metadata blocks card actions and Worker writes', async () => {
  const malformed = '{>>rc-a1b2c3|NOTE: 缺少字段<<}';
  const item = parseItem(malformed);
  assert.deepEqual(itemOps(item), []);
  assert.equal(itemToken(item, malformed), null);
  for (const expected of [malformed, '{author="A" author="B">>重复属性<<}']) {
    const { api, state } = rangeHost(expected);
    api.editor.getSelection = async () => ({ focus: { blockId: 'p', offset: 5 } });
    const request = { first: 'p', blockId: 'p', start: 0, end: expected.length,
      expected, text: '', hash: await digest(expected) };
    const gates = { 'G-WRITE': 'available' };
    for (const action of ['resolve', 'thread-replace']) {
      assert.deepEqual(await inspect(api, { ...request, action }, gates), { code: 'unsupported' });
      assert.equal(await applyRangeReplace(api, { ...request, action }), 'unsupported');
    }
    assert.deepEqual(await inspect(api, { first: 'p', action: 'cursor-op', op: 'strip' }, gates), { code: 'unsupported' });
    assert.deepEqual(state.calls, []);
    assert.equal(state.text, expected);
  }
});

test('resolving or deleting a comment preserves the unwrapped anchor text', () => {
  const comment = '{>>rc-a1b2c3||2026-10-02|NOTE: 正文<<}';
  const source = `{==锚==}${comment}`;
  const token = itemToken(parseItem(source), source);
  assert.equal(resolveTokenEdit(token, 'resolve').text, '锚');
  assert.equal(resolveTokenEdit(token, 'resolve', 'mark').text, `锚~~${comment}~~`);
  assert.equal(resolveTokenEdit(token, 'delete', 'mark').text, '锚');
});

test('semantic edits preserve the exact spelling and identity of table replies', async () => {
  const head = String.raw`{>>rc-test\|Ada\|20261209 10:00\|NOTE[mid=m-root]: 核对<<}`;
  const reply = String.raw`{>>rc-test\|Bo\|20261209 10:01\|REPLY[mid=m-child;to=m-root]: 甲\|乙<<}`;
  const next = String.raw`{>>rc-test\|Ada\|\|REPLY[mid=m-next;to=m-child;kind=ASK]: 子回复<<}`;
  const prefix = '| 左 | {==锚==}' + head;
  const suffix = next + ' | 右 |';
  const { api, state } = rangeHost(prefix + reply + suffix, 'table_row');
  const req = { first: 'p', action: 'thread-replace', blockId: 'p', start: prefix.length, end: prefix.length + reply.length,
    expected: reply, hash: await digest(reply), commentBody: '甲|乙', commentType: 'PRAISE' };
  const gates = { 'G-WRITE': 'available' };
  const unchanged = await inspect(api, { ...req, commentType: '' }, gates);
  assert.equal(await applyRangeReplace(api, unchanged.req), 'unchanged');
  assert.deepEqual(state.calls, []);
  const captured = await inspect(api, req, gates);
  assert.equal(captured.code, 'range');
  assert.equal(await applyRangeReplace(api, captured.req), 'done');
  const changed = reply.replace('to=m-root]', 'to=m-root;kind=PRAISE]');
  assert.equal(state.text, prefix + changed + suffix);
  assert.equal(await applyRangeReplace(api, captured.req), 'stale');
  const edited = { ...req, end: prefix.length + changed.length, expected: changed, hash: await digest(changed),
    commentBody: '甲<<}乙' };
  const invalid = await inspect(api, edited, gates);
  assert.equal(await applyRangeReplace(api, invalid.req), 'syntax');
  assert.equal(state.text, prefix + changed + suffix);
  assert.equal(state.calls.length, 1);
});

test('resolving one message keeps highlights and sibling replies and protects children', async () => {
  const head = '{>>rc-test|Ada||NOTE[mid=m-root]: 首条<<}';
  const branch = '{>>rc-test|Bo||REPLY[mid=m-branch;to=m-root]: 分支<<}';
  const leaf = '{>>rc-test|Ada||REPLY[mid=m-leaf;to=m-branch]: 叶回复<<}';
  const other = '{>>rc-test|Ada||REPLY[mid=m-other;to=m-root]: 同级<<}';
  const highlight = '{==高亮==}';
  const source = `${highlight}${head}${branch}${leaf}${other} 后文`;
  const { api, state } = rangeHost(source);
  api.settings = { get: () => ({ resolutionMode: 'mark' }) };
  const item = parseItem(source);
  const token = itemToken(item, source);
  const request = { first: 'p', action: 'resolve', decision: 'resolve', blockId: 'p', reviewAnchor: 0, threadIndex: 0,
    start: token.from, end: token.to, expected: token.raw, hash: await digest(token.raw) };
  const gates = { 'G-WRITE': 'available' };
  for (const message of [head, branch]) {
    assert.deepEqual(await inspect(api, { ...request, messageStart: source.indexOf(message) }, gates), { code: 'orphan' });
  }
  const start = source.indexOf(leaf);
  const captured = await inspect(api, { ...request, messageStart: start }, gates);
  assert.equal(captured.code, 'range');
  assert.equal(await applyRangeReplace(api, captured.req), 'done');
  assert.equal(state.text, source.replace(leaf, ''));
  assert.deepEqual(state.calls, [{ anchor: { blockId: 'p', offset: start }, focus: { blockId: 'p', offset: start + leaf.length } }]);

  const standalone = rangeHost(`${highlight} 后文`);
  const highlighted = await inspect(standalone.api, { first: 'p', action: 'resolve', decision: 'resolve', blockId: 'p',
    start: 0, end: highlight.length, reviewAnchor: 0, expected: highlight, hash: await digest(highlight) }, gates);
  assert.equal(await applyRangeReplace(standalone.api, highlighted.req), 'done');
  assert.equal(standalone.state.text, '高亮 后文');
});

test('Worker appends replies using the current author and time settings', async () => {
  const head = '{>>Hui|2026-10-02|NOTE: 首条<<}';
  const anchor = '{==锚==}';
  let text = anchor + head;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] },
    editor: { replaceRange: async ({ anchor: from, focus: to }, replacement) => {
      text = text.slice(0, from.offset) + replacement + text.slice(to.offset);
    } },
    settings: { get: () => ({ commentAuthor: 'Ada', commentTime: false }) },
  };
  const request = {
    action: 'thread-replace', first: 'p', blockId: 'p', start: anchor.length, end: text.length,
    expected: head, replyBody: '回复', hash: await digest(head),
  };
  const captured = await inspect(api, request, { 'G-WRITE': 'available' });
  assert.equal(captured.code, 'range');
  assert.equal(await applyRangeReplace(api, captured.req), 'done');
  assert.match(text, /^\{==锚==\}\{>>(rc-[0-9a-f]{6})\|Hui\|2026-10-02\|NOTE: 首条<<\}\{>>\1\|Ada\|\|REPLY: 回复<<\}$/u);

  const expected = text.slice(anchor.length);
  const replyTarget = text.lastIndexOf('{>>');
  const nested = { ...request, end: text.length, expected, replyTarget, replyBody: '子回复', replyCategory: 'PRAISE', hash: await digest(expected) };
  assert.equal(await applyRangeReplace(api, { ...nested, replyTarget: replyTarget + 1 }), 'stale');
  assert.equal(await applyRangeReplace(api, { ...nested, replyCategory: 'REPLY' }), 'metadata');
  const checked = await inspect(api, nested, { 'G-WRITE': 'available' });
  assert.equal(checked.code, 'range');
  assert.equal(await applyRangeReplace(api, checked.req), 'done');
  assert.match(text, /REPLY\[mid=(m-[0-9a-f]{6})\]: 回复<<\}\{>>rc-[0-9a-f]{6}\|Ada\|\|REPLY\[mid=m-[0-9a-f]{6};to=\1;kind=PRAISE\]: 子回复<<\}$/u);
});

test('Worker replies in a table row escape new pipes without writing across columns', async () => {
  const head = String.raw`{>>rc-review\|Ada\|\|NOTE: 首条\|批注<<}`;
  const prefix = '| 左 | {==🌱==}';
  const suffix = ' | 右 |';
  let text = prefix + head + suffix;
  const api = {
    document: { getBlocks: async () => [{ id: 'p', type: 'table_row', text }] },
    editor: { replaceRange: async ({ anchor, focus }, replacement) => {
      text = text.slice(0, anchor.offset) + replacement + text.slice(focus.offset);
    } },
    settings: { get: () => ({ commentAuthor: 'Bob', commentTime: false }) },
  };
  const request = { action: 'thread-replace', first: 'p', blockId: 'p', start: prefix.length,
    end: prefix.length + head.length, expected: head, replyBody: '答|复', hash: await digest(head) };
  const captured = await inspect(api, request, { 'G-WRITE': 'available' });
  assert.equal(captured.code, 'range');
  assert.equal(await applyRangeReplace(api, captured.req), 'done');
  assert.equal(text, prefix + head + String.raw`{>>rc-review\|Bob\|\|REPLY: 答\|复<<}` + suffix);
});

test('inspect refuses thread-replace on an invalid thread shape', async () => {
  const text = '{>>rc-a1b2c3|A|2026-10-02|NOTE: 甲<<} {>>rc-a1b2c3|B|2026-10-02|NOTE: 乙<<}';
  const start = text.indexOf('{>>');
  const end = text.length;
  const api = { document: { getBlocks: async () => [{ id: 'p', type: 'paragraph', text }] } };
  const expected = text.slice(start, end);
  const req = {
    action: 'thread-replace', first: 'p', blockId: 'p', start, end,
    expected, text: expected, hash: await digest(expected),
  };
  assert.equal((await inspect(api, req, { 'G-WRITE': 'available' })).code, 'invalid-thread');
});

test('acceptAllPrompt: null when nothing to accept, otherwise states scope and undo', () => {
  assert.equal(acceptAllPrompt({ changes: 0, comments: 0 }), null);
  assert.equal(acceptAllPrompt(), null);
  const prompt = acceptAllPrompt({ changes: 3, comments: 2 });
  assert.equal(prompt.title, '确认全部接受？');
  assert.match(prompt.message, /3 处待审阅修订/);
  assert.match(prompt.message, /高亮和批注会保留/);
  assert.match(prompt.message, /撤销/);
  assert.equal(prompt.cancelLabel, '取消');
  assert.equal(acceptAllPrompt({ changes: 0, comments: 2 }, 'reject'), null);
});

test('commandPanelAction maps every catalog command to a panel action', () => {
  assert.deepEqual(commandPanelAction('mark-addition'), { kind: 'tool', action: 'addition' });
  assert.deepEqual(commandPanelAction('comment-selection'), { kind: 'tool', action: 'comment' });
  assert.deepEqual(commandPanelAction('strip-at-cursor'), { kind: 'cursor', op: 'strip' });
  assert.deepEqual(commandPanelAction('accept-change-at-cursor'), { kind: 'cursor', op: 'accept' });
  assert.deepEqual(commandPanelAction('accept-all-changes'), { kind: 'view', action: 'accept-all' });
  assert.deepEqual(commandPanelAction('copy-clean-text'), { kind: 'view', action: 'copy-clean' });
  assert.deepEqual(commandPanelAction('refresh-review-panel'), { kind: 'view', action: 'refresh-review-panel' });
  assert.equal(commandPanelAction('toggle-accepted-view'), null);
  assert.equal(commandPanelAction('nope'), null);
});

test('write gates: unknown/blocked stays closed; only available opens', () => {
  // Every write intent maps to a gate.
  assert.equal(requiredGate('bulk-accept'), 'G-BULK');
  for (const action of ['resolve', 'thread-replace', 'cursor-op', 'addition', 'deletion',
    'highlight', 'substitution', 'comment']) {
    assert.equal(requiredGate(action), 'G-WRITE', action);
  }
  assert.equal(requiredGate('locate'), null);
  // Read-only actions are always allowed.
  assert.equal(gateOpen('locate', {}), true);
  // Writes stay closed for unknown/blocked/missing.
  assert.equal(gateOpen('resolve', {}), false);
  assert.equal(gateOpen('resolve', { 'G-WRITE': 'unknown' }), false);
  assert.equal(gateOpen('resolve', { 'G-WRITE': 'blocked' }), false);
  assert.equal(gateOpen('resolve', { 'G-WRITE': 'available' }), true);
  assert.equal(gateOpen('bulk-accept', { 'G-WRITE': 'available' }), false, 'bulk needs its own gate');
  assert.equal(gateOpen('bulk-accept', { 'G-BULK': 'available' }), true);
});

test('editing individual replies and resolving comments or highlights require the write gate', () => {
  for (const action of ['comment-edit-reply', 'comment-resolve', 'highlight-resolve']) {
    assert.equal(operationEnabled(action, {}), false);
    assert.equal(operationEnabled(action, { 'G-WRITE': 'available' }), true);
  }
});

test('itemToken carries handled state and handled changes hide approval actions', () => {
  const raw = '{++新++}';
  const openToken = itemToken(parseItem(raw), raw);
  assert.equal(Boolean(openToken.reviewWrapped), false);
  assert.equal(resolveTokenEdit(openToken, 'reject').text, '');
  assert.equal(resolveTokenEdit(openToken, 'reject', 'mark').text, `~~${raw}~~`);
  assert.equal(resolveTokenEdit(openToken, 'accept').text, '新');

  const source = `~~${raw}~~`;
  const handledItem = parseItem(source);
  const handledToken = itemToken(handledItem, source);
  assert.equal(handledToken.reviewWrapped, true);
  assert.equal(handledToken.outerFrom, 0);
  assert.equal(handledToken.outerTo, source.length);
  assert.deepEqual(itemOps(handledItem), []);
  for (const decision of ['accept', 'reject']) {
    const edit = resolveTokenEdit(handledToken, decision);
    assert.equal(edit.text, edit.expected);
  }
});

test('FR-11: clipboard status distinguishes missing API from a failed write', () => {
  // No clipboard API at all.
  assert.equal(clipboardResult({ available: false, wrote: false }), 'unsupported');
  // API present but the write threw.
  assert.equal(clipboardResult({ available: true, wrote: false }), 'failed');
  // Success only when a write actually happened.
  assert.equal(clipboardResult({ available: true, wrote: true }), 'done');
  // The panel wires both helpers instead of inlining its own status.
  assert.match(panelSource, /prepareClipboardPayload\(snapshot\.cleanText\)/);
  assert.match(panelSource, /clipboardResult\(\{ available, wrote \}\)/);
});

test('B08: Copy Clean Text never reports success for an empty projection', () => {
  // Normal text may be copied.
  assert.equal(copyGuard('保留的文字'), null);
  // Empty / whitespace-only / missing projections are blocked with a message.
  for (const value of ['', '   ', '\n', null, undefined]) {
    const message = copyGuard(value);
    assert.ok(message, 'expected a guard message for ' + JSON.stringify(value));
    assert.match(message, /没有可复制的正文内容/);
  }
  // A document that is only deletions/comments projects to empty, so the same
  // guard applies; the panel runs it on the prepared payload before writing.
  assert.match(panelSource, /copyGuard\(payload\.ok \? payload\.text : null\)/);
});
