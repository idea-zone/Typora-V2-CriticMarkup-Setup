import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { appendReviewReply, applyReviewEdit, captureReviewEdit, commentViews, createReviewComment, createReviewToolbar, renderComment, renderCommentGroup, renderReplyTrigger, planNativeReviewResolution, reviewSourceRange, reviewLines, reviewProjection, selectNativeReviewRows } from '../src/experiments/native-review/native-review.mjs';
import { bridgeSource, patchRenderer } from '../src/experiments/native-review/prepare.mjs';
import { createReviewSession } from '../src/extension/views/session.js';

const node = (type, props) => ({ type, ...props });
const jsx = { jsx: node, jsxs: node };
const documentFor = blocks => ({ getBlock: id => blocks[id], version: 1 });
const descendants = function* (element) {
  if (!element || typeof element !== 'object') return;
  yield element;
  for (const child of [element.children].flat()) yield* descendants(child);
};

function commentRow(text, source, from = 0, blockId = 'p') {
  const mark = `{>>${text}<<}`;
  const start = source.indexOf(mark, from);
  assert(start >= 0, `Missing fixture text: ${text}`);
  return [{ kind: 'comment', text }, { blockId, from: start, to: start + mark.length }];
}

const rootText = 'rc-thread|林青|2026-12-05|ASK: 按哪种币种结算？';
const replyText = 'rc-thread|周宁|2026-12-06|REPLY: 人民币';
const anchor = '{==合同==}';
const threaded = `${anchor}{>>${rootText}<<}{>>${replyText}<<}`;

function threadedRows() {
  const attached = [{ kind: 'highlight', text: '合同', comment: rootText }, { blockId: 'p', from: 0, to: anchor.length + rootText.length + 6 }];
  return [attached, commentRow(replyText, threaded)];
}

function block(text) { return { text, type: 'paragraph' }; }

test('renders metadata and foldable replies for verified attached and standalone rows', () => {
  const rows = threadedRows();
  const views = commentViews(documentFor({ p: block(threaded) }), rows);
  const view = views.get(rows[0]);
  assert.deepEqual([view.message.author, view.message.date, view.message.type, view.message.body], ['林青', '2026-12-05', 'ASK', '按哪种币种结算？']);
  assert.deepEqual(view.replies.map(reply => reply.author), ['周宁']);
  assert.equal(views.get(rows[1]).message.type, 'REPLY');
  const rendered = [...descendants(renderComment(jsx, () => '审阅', view))];
  assert(rendered.some(el => el.type === 'summary' && el.children === '1 条回复'));
  assert(rendered.some(el => el.type === 'time' && el.children === '20261206' && el.title === '2026-12-06'));
  let stopped = false;
  rendered.find(el => el.type === 'details').onClick({ stopPropagation: () => { stopped = true; } });
  assert(stopped);
});

test('adjacent unlinked comments render as highlight peers or direct replies to the first comment', () => {
  for (const highlighted of [true, false]) {
    const text = `${highlighted ? anchor : ''}{>>甲<<}{>>乙<<}{>>丙<<} {>>分隔<<}`;
    const first = commentRow('甲', text);
    if (highlighted) {
      first[0] = { kind: 'highlight', text: '合同', comment: '甲' };
      first[1].from = 0;
    }
    const second = commentRow('乙', text);
    const third = commentRow('丙', text);
    const separate = commentRow('分隔', text);
    const document = documentFor({ p: block(text) });
    const views = commentViews(document, [first, second, third, separate]);
    const head = views.get(first);
    assert.deepEqual(head.companions.map(({ row }) => row), [second, third]);
    assert.equal(views.get(second).replyTarget.start, second[1].from);
    assert.equal(views.get(second).nested, true);
    assert.equal(views.get(third).nested, true);
    assert.equal(views.get(separate).nested, undefined);
    const tree = renderCommentGroup(jsx, () => '审阅', head, view => node('span', { children: view.message.body }),
      (row, view) => node('button', { children: [row[1].from, view.replyTarget.start] }));
    if (highlighted) {
      assert.equal(tree.type, 'details');
      assert.equal(tree.open, true);
      assert.equal(tree.children[0].type, 'summary');
      assert.equal(tree.children[0].children, '3 条对高亮的批注');
      assert.equal(tree.children[1]['aria-label'], '对高亮的批注');
      assert.equal(tree.children[1].children.length, 3);
      let propagated = true;
      tree.onClick({ stopPropagation: () => { propagated = false; } });
      assert.equal(propagated, false);
    } else {
      const details = tree.children[1];
      assert.equal(details.children[0].children, '2 条对首条批注的回复');
      assert.equal(details.children[1].children.length, 2);
    }
    assert.deepEqual([...descendants(tree)].filter(el => el.type === 'button').map(el => el.children),
      [[second[1].from, second[1].from], [third[1].from, third[1].from]]);
    assert.equal(commentViews(document, [second, third]).get(second).nested, undefined);
  }
});

test('source position separates equal bodies and old tuples do not attach after a document switch', () => {
  const one = '第一位|2026-12-05|NOTE: 同文';
  const two = '第二位|2026-12-06|EDIT: 同文';
  const text = `😀 {>>${one}<<} {>>${two}<<}`;
  const rows = [commentRow(one, text), commentRow(two, text)];
  const views = commentViews(documentFor({ p: block(text) }), rows);
  assert.equal(views.get(rows[0]).message.author, '第一位');
  assert.equal(views.get(rows[1]).message.author, '第二位');
  assert.equal(commentViews(documentFor({ p: block(text.replace('第一位', '另一位').replace('第二位', '第三位')) }), rows).size, 0);
});

test('plain native notes can be replied to, while ambiguous IDs and mismatched ranges fall back', () => {
  const plain = '没有元数据';
  const text = `${threaded} {>>${plain}<<}`;
  const [first, reply] = threadedRows();
  const raw = commentRow(plain, text);
  const duplicate = commentRow(rootText, `{>>${rootText}<<}`, 0, 'other');
  const current = documentFor({ p: block(text), other: block(`{>>${rootText}<<}`) });
  const views = commentViews(current, [first, reply, raw, duplicate]);
  assert.equal(views.size, 1);
  assert.equal(views.get(raw).message.body, plain);
  assert(views.get(raw).replyTarget);
  assert.equal(commentViews(current, [[first[0], { ...first[1], to: first[1].to + 1 }]]).size, 0);
  assert.equal(commentViews(current, [first, first]).size, 0);
});

test('the prepared bridge is self-contained and an unknown renderer is rejected', async () => {
  const bridge = await bridgeSource();
  const runtime = runInNewContext(bridge);
  assert.equal(runtime.commentViews(documentFor({ p: block(threaded) }), threadedRows()).size, 2);
  assert.throws(() => patchRenderer('unrecognized build', bridge), /Unsupported Typora renderer/);
});

test('fixture review numbers follow the editor through mixed comment runs and optional footnotes', async () => {
  const markdown = await readFile(new URL('./fixtures/typora-review-styles.md', import.meta.url), 'utf8');
  const blocks = markdown.trimEnd().split(/\r?\n\r?\n/u).map((text, index) => ({
    id: String(index), type: text.startsWith('[^') ? 'def_footnote' : 'paragraph', text,
  }));
  const document = { ...documentFor(Object.fromEntries(blocks.map(block => [block.id, block]))), root: { children: blocks } };
  const rows = [];
  for (const { id, text } of blocks) {
    const inline = text.replace(/`[^`]*`/gu, match => ' '.repeat(match.length));
    for (const match of inline.matchAll(/\{(\+\+|--|~~|==)(.*?)\1\}/gu)) {
      rows.push([{ kind: ({ '++': 'addition', '--': 'deletion', '~~': 'substitution', '==': 'highlight' })[match[1]], text: match[2] },
        { blockId: id, from: match.index, to: match.index + match[0].length }]);
    }
    for (const match of text.matchAll(/\{>>(.*?)<<\}/gu)) rows.push(commentRow(match[1], text, match.index, id));
  }
  rows.sort(([, a], [, b]) => Number(a.blockId) - Number(b.blockId) || a.from - b.from);
  const nativeRows = [];
  for (const row of rows) {
    const previous = nativeRows.at(-1);
    if (row[0].kind === 'comment' && previous && previous[0].kind !== 'comment' && previous[0].comment === undefined &&
        previous[1].blockId === row[1].blockId && previous[1].to === row[1].from) {
      previous[0].comment = row[0].text;
      previous[1].to = row[1].to;
    } else nativeRows.push(row);
  }
  const projection = reviewProjection(document, nativeRows);
  const following = nativeRows.find(([change]) => change.text === '下一项');
  const deletion = nativeRows.find(([change]) => change.text === '中间修订');
  const footnote = projection.rows.find(([change]) => change.footnote);
  const nextRevision = nativeRows.find(([change]) => change.text === '编号接续');
  assert.equal(projection.numbers.get(following), 6);
  assert.equal(projection.numbers.get(nativeRows.find(([change]) => change.text === '另一组评论2')), undefined);
  assert.equal(projection.rows.filter(([change]) => change.footnote).length, 1);
  assert.equal(projection.numbers.get(deletion), 9);
  assert.equal(projection.attachedNumbers.get(deletion), 10);
  assert.equal(projection.numbers.get(footnote), 12);
  assert.equal(projection.numbers.get(nextRevision), 13);
  assert.equal(footnote[0].comment, '这是一条需要补充来源的批注。');
  assert.equal(reviewLines(document, projection.rows, () => markdown).get(footnote[1]), 13);
  assert.deepEqual(reviewSourceRange(document, footnote), { blockId: footnote[1].blockId, from: footnote[1].from, to: footnote[1].to });
  const disabled = reviewProjection(document, nativeRows, false);
  assert.equal(disabled.rows, nativeRows);
  assert.equal(disabled.numbers.get(nextRevision), 12);
});

test('native search combines card metadata, sections, both sides of revisions and the selected filter', () => {
  const root = 'rc-tree|Ada||ASK[mid=m-root]: 付款币种';
  const reply = 'rc-tree|林宁||REPLY[mid=m-first;to=m-root;kind=NOTE]: 第一条';
  const final = 'rc-tree|Ada||REPLY[mid=m-last;to=m-first;kind=PRAISE]: 已核对';
  const diff = '{~~USD~>人民币~~}';
  const footnote = '==汇率==[^a]';
  const p = { ...block(`${diff} ${anchor}{>>${root}<<}{>>${reply}<<}{>>${final}<<} ${footnote}`), id: 'p' };
  const other = { ...block(diff), id: 'other' };
  const blocks = [{ id: 'h1', type: 'h2', text: '合同条款' }, p, { id: 'h2', type: 'h2', text: '附录' }, other,
    { id: 'a', type: 'def_footnote', text: '[^a]: 核对来源' }];
  const document = { ...documentFor({ p, other }), root: { children: blocks } };
  const change = [{ kind: 'substitution', text: 'USD', replacement: '人民币' }, { blockId: 'p', from: 0, to: diff.length }];
  const duplicate = [change[0], { ...change[1], blockId: 'other' }];
  const main = [{ kind: 'highlight', text: '合同', comment: root }, { ...commentRow(root, p.text)[1], from: diff.length + 1 }];
  const rows = [change, main, commentRow(reply, p.text), commentRow(final, p.text), duplicate];
  const projection = reviewProjection(document, rows);
  const find = (query, filter = 'all') => selectNativeReviewRows(projection, query, filter).map(({ row }) => row);
  assert.deepEqual(find(' USD  人民币 替换 合同条款 ', 'revision'), [change]);
  assert.deepEqual(find('usd 附录', 'revision'), [duplicate]);
  assert.deepEqual(find('replaced', 'revision'), [change, duplicate]);
  assert.deepEqual(find('合同条款 林宁 PRAISE 已核对', 'comment'), [main]);
  assert.deepEqual(find('赞赏 付款币种 提问 ADA', 'highlight'), [main]);
  assert.deepEqual(find('已核对', 'revision'), []);
  assert.deepEqual(find('核对来源 汇率', 'comment'), [projection.rows.find(([change]) => change.footnote)]);
  assert.deepEqual(find('已核对 不存在'), []);
  assert.deepEqual(selectNativeReviewRows(reviewProjection(document, rows, false), '核对来源', 'comment'), []);
  assert.equal(projection.numbers.get(duplicate), 4);
  const target = projection.views.get(main).replyTarget;
  assert.deepEqual(selectNativeReviewRows(projection, '找不到', 'revision', { target }), [
    { row: main, change: main[0], visible: false },
  ]);
  document.getBlock = () => assert.fail('list search must use the prepared projection');
  assert.deepEqual(find('林宁', 'comment'), [main]);
});

test('handled native search deduplicates reported rows and keeps pending threads separate', () => {
  const pending = 'NOTE: 待确认';
  const handled = 'Ada|EDIT: 归档意见';
  const legacy = '林宁|ASK: 旧式已结';
  const first = 'rc-old|Ada||NOTE[mid=m-root]: 已归档主批注';
  const reply = 'rc-old|林宁||REPLY[mid=m-reply;to=m-root;kind=PRAISE]: 已归档回复';
  const removed = '{--旧版本--}';
  const p = { ...block(`${anchor}{>>${pending}<<}~~{>>${handled}<<}~~ ~~${removed}~~ {>>~~${legacy}~~<<} ~~{>>${first}<<}{>>${reply}<<}~~`), id: 'p' };
  const document = { ...documentFor({ p }), root: { children: [{ id: 'intro', type: 'h1', text: '# 归档章节' }, p] } };
  const primary = [{ kind: 'highlight', text: '合同', comment: pending }, { ...commentRow(pending, p.text)[1], from: 0 }];
  const from = p.text.indexOf(removed);
  const nativeDeletion = [{ kind: 'deletion', text: '旧版本' }, { blockId: 'p', from, to: from + removed.length }];
  const rows = [primary, commentRow(handled, p.text), nativeDeletion, commentRow(`~~${legacy}~~`, p.text),
    commentRow(first, p.text), commentRow(reply, p.text)];
  const projection = reviewProjection(document, rows);
  const find = (query, filter = 'handled') => selectNativeReviewRows(projection, query, filter);
  assert.deepEqual(find('', 'all').map(({ row }) => row), [primary]);
  assert.deepEqual(find('归档意见', 'comment'), []);
  assert.deepEqual(find('待确认'), []);
  assert.equal(find('归档章节 删除 旧版本').length, 1);
  assert.equal(find('提问 林宁 旧式已结').length, 1);
  const [record] = find('归档章节 赞赏 林宁 已归档回复');
  assert.equal(record.change.handled, true);
  const view = projection.views.get(record.row);
  assert.equal(view.replies[0].body, '已归档回复');
  assert.equal(reviewSourceRange(document, view.replyRows[0]).from, rows.at(-1)[1].from);
  assert.equal(find('').length, 4);
  p.text = p.text.replace('已归档回复', '被更新回复');
  assert.equal(reviewSourceRange(document, view.replyRows[0]), null);
});

test('line numbers use the original indentation and EOLs, and repeated blocks stay distinct', () => {
  const text = '前一行\r\n{++新增++}';
  const blocks = ['a', 'b'].map(id => ({ ...block(text), id }));
  const doc = { root: { children: blocks } };
  const rows = blocks.map(({ id }) => [{ kind: 'addition' }, { blockId: id, from: 5, to: text.length }]);
  const lines = reviewLines(doc, rows, () => `# 标题\r\n\r\n${text}\r\n\r\n${text}\r\n`);
  assert.deepEqual(rows.map(([, range]) => lines.get(range)), [4, 7]);
  assert.equal(reviewLines(doc, rows, () => text).size, 0);
});

test('toolbar edits reuse the V2 rules for all five marks and refuse stale or read-only writes', () => {
  const p = { ...block('字样'), id: 'p' };
  const document = { ...documentFor({ p }), root: { children: [p] } };
  const editor = { document, options: {}, selection: { anchor: { blockId: 'p', offset: 2 }, focus: { blockId: 'p', offset: 0 } } };
  const actions = [
    ['addition', '', /^\{\+\+字样\+\+\}$/u],
    ['deletion', '', /^\{--字样--\}$/u],
    ['substitution', '新句', /^\{~~字样~>新句~~\}$/u],
    ['highlight', '', /^\{==字样==\}$/u],
    ['comment', '问题', /^\{==字样==\}\{>>某人\|ASK: 问题<<\}$/u],
  ];
  for (const [action, input, expected] of actions) {
    const draft = captureReviewEdit(editor, action);
    applyReviewEdit(editor, draft, input, { commentAuthor: '某人', commentType: 'ASK', commentTime: false }, (text, range) => {
      assert.match(text, expected);
      assert.deepEqual([range.anchor.offset, range.focus.offset], [0, 2]);
      return true;
    });
  }
  const draft = captureReviewEdit(editor, 'comment');
  document.version++;
  assert.throws(() => applyReviewEdit(editor, draft, 'x', {}, () => assert.fail('stale write')), /stale/);
  editor.options.readOnly = true;
  assert.throws(() => captureReviewEdit(editor, 'addition'), /excluded/);
});

test('the comment form uses the saved default and writes the type chosen for this comment only', () => {
  const p = { ...block('原文'), id: 'p' };
  const document = { ...documentFor({ p }), root: { children: [p] } };
  const editor = { document, options: {}, selection: { anchor: { blockId: 'p', offset: 0 }, focus: { blockId: 'p', offset: 2 } } };
  const slots = [];
  let next = 0;
  const Toolbar = createReviewToolbar(jsx, { useState(initial) {
    const slot = next++;
    if (!(slot in slots)) slots[slot] = initial;
    return [slots[slot], value => { slots[slot] = value; }];
  } });
  const saved = { commentAuthor: '张三', commentType: 'ASK', commentTime: false };
  const writes = [];
  function render() {
    next = 0;
    return [...descendants(Toolbar({ editor, settings: () => saved, translate: () => '审阅',
      write: text => { writes.push(text); return true; } }))];
  }
  render().find(el => el['data-kind'] === 'comment').onClick();
  const expanded = render();
  assert.equal(expanded.find(el => el['data-kind'] === 'comment')['aria-expanded'], true);
  const picker = expanded.find(el => el.type === 'select');
  assert.equal(picker.defaultValue, 'ASK');
  assert.deepEqual(picker.children.map(option => option.value), ['ASK', 'EDIT', 'PRAISE', 'NOTE']);
  expanded.find(el => el.type === 'form').onSubmit({ preventDefault() {}, currentTarget: {
    elements: { note: { value: '请核对' }, commentType: { value: 'EDIT' } },
  } });
  assert.deepEqual(writes, ['{==原文==}{>>张三|EDIT: 请核对<<}']);
  assert.equal(saved.commentType, 'ASK');
  assert(!render().some(el => el.type === 'form'));
  render().find(el => el['data-kind'] === 'substitution').onClick();
  assert(!render().some(el => el.type === 'select'));
});

test('append upgrades a plain comment once, then extends the same thread and rejects stale drafts', () => {
  const plain = '原生意见';
  const p = { ...block(`{>>${plain}<<} 后文`), id: 'p' };
  const document = { ...documentFor({ p }), root: { children: [p] } };
  const editor = { document, options: {} };
  const settings = { commentAuthor: '李四', commentTime: false };
  const row = commentRow(plain, p.text);
  const firstTarget = commentViews(document, [row]).get(row).replyTarget;
  const write = (text, range) => {
    p.text = p.text.slice(0, range.anchor.offset) + text + p.text.slice(range.focus.offset);
    return true;
  };
  appendReviewReply(editor, firstTarget, '第一条', settings, write, 'rc-new');
  assert.equal(p.text, '{>>rc-new|||NOTE: 原生意见<<}{>>rc-new|李四||REPLY: 第一条<<} 后文');
  assert.throws(() => appendReviewReply(editor, firstTarget, '过期', settings, write), /stale/);
  const rows = [commentRow('rc-new|||NOTE: 原生意见', p.text), commentRow('rc-new|李四||REPLY: 第一条', p.text)];
  const next = commentViews(document, rows).get(rows[0]);
  assert.deepEqual(next.replies.map(reply => reply.body), ['第一条']);
  appendReviewReply(editor, next.replyTarget, '第二条\n补充', settings, write, 'rc-unused');
  assert.equal(p.text, '{>>rc-new|||NOTE: 原生意见<<}{>>rc-new|李四||REPLY: 第一条<<}{>>rc-new|李四||REPLY: 第二条\\n补充<<} 后文');
  const freshRows = [...rows, commentRow('rc-new|李四||REPLY: 第二条\\n补充', p.text)];
  const target = commentViews(document, freshRows).get(rows[0]).replyTarget;
  assert.throws(() => appendReviewReply(editor, target, '破坏<<}语法', settings, () => assert.fail('invalid write')), /syntax/);
});

test('enhanced review replies to a short table comment using escaped metadata and body pipes', () => {
  const note = String.raw`Ada\|NOTE: A\|B`;
  const p = { id: 'p', type: 'table_cell', text: `{>>${note}<<}` };
  const neighbor = { id: 'q', type: 'table_cell', text: '右侧' };
  const document = { ...documentFor({ p, q: neighbor }), root: { children: [p, neighbor] } };
  const row = commentRow(note, p.text);
  const view = commentViews(document, [row]).get(row);
  assert.equal(view.message.author, 'Ada');
  assert.equal(view.message.body, 'A|B');
  appendReviewReply({ document, options: {} }, view.replyTarget, 'C|D', { commentAuthor: 'Bob', commentTime: false }, (text, range) => {
    assert.equal(range.anchor.blockId, 'p');
    assert.equal(range.focus.blockId, 'p');
    p.text = text;
    return true;
  }, 'rc-table');
  assert.equal(p.text, String.raw`{>>rc-table\|Ada\|\|NOTE: A\|B<<}{>>rc-table\|Bob\|\|REPLY: C\|D<<}`);
  assert.equal(neighbor.text, '右侧');
});

test('send a reply directly from the card without triggering its locate action', () => {
  const p = { ...block(threaded), id: 'p' };
  const document = { ...documentFor({ p }), root: { children: [p] } };
  const rows = threadedRows();
  const view = commentViews(document, rows).get(rows[0]);
  const slots = [];
  let next = 0;
  const Component = createReviewComment(jsx, { useState(initial) {
    const slot = next++;
    if (!(slot in slots)) slots[slot] = initial;
    return [slots[slot], value => { slots[slot] = value; }];
  } });
  const writes = [];
  const editor = { document, options: {} };
  const translate = () => '审阅';
  let draft = null;
  let focused = false;
  const setDraft = value => { draft = value; };
  const trigger = message => renderReplyTrigger(jsx, translate, editor, view, message, draft, setDraft);
  function render() {
    next = 0;
    return Component({ editor, view, translate, draft, setDraft, renderReplyActions: (_, message) => trigger(message),
      write: text => { writes.push(text); return true; }, settings: () => ({ commentAuthor: '张三', commentType: 'ASK', commentTime: false }) });
  }
  let stopped = false;
  const click = { stopPropagation: () => { stopped = true; }, currentTarget: { focus: () => { focused = true; } } };
  const root = trigger(view.message);
  assert.equal(root.children['aria-hidden'], true);
  assert.equal(root['aria-label'], '回复');
  root.onClick(click);
  assert.equal(render().children[1].type, 'form');
  [...descendants(render().children[1])].find(el => el.type === 'button' && el['aria-label'] === '取消回复').onClick();
  assert(focused);
  const reply = [...descendants(render())].find(el => el.className?.includes('cm-native-reply-trigger'));
  reply.onClick(click);
  assert(stopped);
  const thread = render();
  assert.equal(thread.children[1], null);
  const row = [...descendants(thread)].find(el => el.type === 'li');
  const form = row.children[2];
  assert.equal(form.type, 'form');
  const [header, body] = form.children;
  assert.deepEqual(header.children.map(node => node.type), ['span', 'strong', 'select', 'button']);
  assert.deepEqual(header.children.slice(0, 2).map(node => node.children), ['张', '张三']);
  assert.equal(header.children[3]['aria-label'], '取消回复');
  assert.deepEqual(body.children.map(node => node.type), ['textarea', 'submit']);
  assert.equal(body.children[1]['aria-label'], '发送回复');
  let submissions = 0;
  const key = { key: 'Enter', ctrlKey: true, stopPropagation() {}, preventDefault() {},
    currentTarget: { requestSubmit() { submissions++; } } };
  form.onKeyDown({ ...key, isComposing: true });
  assert.equal(submissions, 0);
  form.onKeyDown(key);
  assert.equal(submissions, 1);
  assert.equal(row.children[1]['aria-expanded'], true);
  const picker = [...descendants(form)].find(el => el.type === 'select');
  assert.equal(picker.defaultValue, 'ASK');
  assert.deepEqual(picker.children.map(option => option.value), ['ASK', 'EDIT', 'PRAISE', 'NOTE']);
  form.onSubmit({ preventDefault() {}, currentTarget: { elements: { reply: { value: '收到' }, commentType: { value: 'PRAISE' } } } });
  const linked = writes[0].match(/REPLY\[mid=(m-[0-9a-f]{6})\]: 人民币<<\}\{>>rc-thread\|张三\|\|REPLY\[mid=(m-[0-9a-f]{6});to=\1;kind=PRAISE\]: 收到<<\}$/u);
  assert(linked);
  assert.notEqual(linked[1], linked[2]);
  const updated = anchor + writes[0];
  p.text = updated;
  const prior = commentRow(`rc-thread|周宁|2026-12-06|REPLY[mid=${linked[1]}]: 人民币`, updated);
  const last = commentRow(`rc-thread|张三||REPLY[mid=${linked[2]};to=${linked[1]};kind=PRAISE]: 收到`, updated);
  const newView = commentViews(document, [rows[0], prior, last]).get(rows[0]);
  const rendered = [...descendants(renderComment(jsx, translate, newView))];
  const link = rendered.find(el => el.className === 'cm-native-reply-reference');
  assert.equal(link.children, '回复 第 1 条回复 · 周宁');
  assert.equal(link.title, '人民币');
  assert(rendered.some(el => el.className === 'cm-native-comment-type' && el['data-type'] === 'PRAISE'));
  const destinationCalls = [];
  link.onClick({ stopPropagation() {}, currentTarget: { closest: () => ({ querySelector: selector => {
    assert.equal(selector, '[data-cm-message-index="1"]');
    return { scrollIntoView: () => destinationCalls.push('scroll'), focus: () => destinationCalls.push('focus') };
  } }) } });
  assert.deepEqual(destinationCalls, ['scroll', 'focus']);
  assert(![...descendants(render())].some(el => el.type === 'form'));
});

test('inline comment edit prefills the original and saves only its exact source range', () => {
  for (const [separator, type] of [['|', 'paragraph'], ['\\|', 'table_cell']]) {
    const root = ['rc-thread', '林青', '20261209 10:30', 'ASK[mid=m-root]:  旧\\|文'].join(separator);
    const reply = ['rc-thread', '周宁', '', 'REPLY[mid=m-child;to=m-root]: 回复'].join(separator);
    const p = { id: 'p', type, text: `${anchor}{>>${root}<<}{>>${reply}<<}尾` };
    const document = { ...documentFor({ p }), root: { children: [p] } };
    const attached = [{ kind: 'highlight', text: '合同', comment: root }, { blockId: 'p', from: 0, to: anchor.length + root.length + 6 }];
    const view = commentViews(document, [attached, commentRow(reply, p.text)]).get(attached);
    const editor = { document, options: {} };
    const Component = createReviewComment(jsx, { useState: initial => {
      if (error === undefined) error = initial;
      return [error, value => { error = value; }];
    } });
    let draft = null;
    let error;
    let focused = false;
    const writes = [];
    const setDraft = value => { draft = value; };
    const translate = () => '审阅';
    const trigger = () => renderReplyTrigger(jsx, translate, editor, view, view.message, draft, setDraft, true);
    const open = () => trigger().onClick({ stopPropagation() {}, currentTarget: { focus() { focused = true; } } });
    const currentForm = () => [...descendants(Component({ editor, view, translate, draft, setDraft, settings: () => ({}),
      write: (markup, range) => { writes.push([markup, range]); return true; } }))].find(node => node.type === 'form');
    const submit = (body, category) => currentForm().onSubmit({ preventDefault() {},
      currentTarget: { elements: { reply: { value: body }, commentType: { value: category } } } });
    assert.equal(trigger()['aria-label'], '编辑批注');
    open();
    assert.equal(trigger()['aria-expanded'], true);
    const firstForm = [...descendants(currentForm())];
    assert.equal(firstForm.find(el => el.type === 'textarea').defaultValue, '旧|文');
    assert.equal(firstForm.find(el => el.type === 'select').defaultValue, 'ASK');
    assert.equal(firstForm.find(el => el.type === 'strong').children, '林青');
    submit('旧|文', 'ASK');
    assert.equal(writes.length, 0);
    assert(focused);
    open();
    submit('旧|文', 'NOTE');
    const range = { anchor: { blockId: 'p', offset: anchor.length }, focus: { blockId: 'p', offset: anchor.length + root.length + 6 } };
    assert.deepEqual(writes.pop(), [`{>>${root.replace('ASK[', 'NOTE[')}<<}`, range]);
    open();
    submit('新|文\n第二行', 'EDIT');
    const [markup, writtenRange] = writes.pop();
    assert.equal(markup, `{>>${['rc-thread', '林青', '20261209 10:30', 'EDIT[mid=m-root]:  新\\|文\\n第二行'].join(separator)}<<}`);
    assert.deepEqual(writtenRange, range);
    assert.equal(p.text.slice(writtenRange.focus.offset), `{>>${reply}<<}尾`);
    open();
    submit('含提前关闭 <<} 的内容', 'NOTE');
    assert.equal(error.code, 'syntax');
    document.version++;
    submit('过期内容', 'NOTE');
    assert.equal(error.code, 'stale');
    assert.equal(writes.length, 0);
    editor.options.readOnly = true;
    assert.equal(trigger(), null);
  }
});

test('each reply branch follows its parent and siblings preserve sending order', () => {
  const targets = [null, 'm-root', 'm-1', 'm-root', 'm-2', 'm-4', 'm-5', 'm-missing', 'm-9', null, 'm-1'];
  const messages = targets.map((replyTo, index) => ({
    body: `消息 ${index}`, type: index ? 'REPLY' : 'NOTE', range: { start: index * 20 },
    messageId: index ? `m-${index}` : 'm-root', replyTo,
  }));
  const replyRows = messages.slice(1).map((_, i) => i + 1);
  const tree = renderComment(jsx, () => '审阅', { message: messages[0], replies: messages.slice(1), replyRows },
    row => jsx.jsx('button', { 'data-source-row': row }));
  const list = [...descendants(tree)].find(el => el.type === 'ol');
  assert.deepEqual(list.children.map(row => row['data-reply-depth']), [0, 1, 2, 3, 3, 1, 0, 0, 0, 0]);
  const order = [1, 2, 4, 5, 6, 10, 3, 7, 8, 9];
  assert.deepEqual(list.children.map(row => [...descendants(row)].find(el =>
    el.className === 'cm-native-comment-body').children), order.map(index => messages[index].body));
  assert.deepEqual(list.children.map(row => row.children[1]['data-source-row']), order);
  assert.equal([...descendants(tree)].filter(el => el.className === 'cm-native-reply-reference-missing').length, 2);
});

const renderer = process.env.TYPORA_PROTOTYPE_TEST_RENDERER;
test('the approval session can verify a marker caret through the stock beta4 reveal handler', { skip: !renderer }, async () => {
  const source = await readFile(renderer, 'utf8');
  assert.equal(createHash('sha256').update(source).digest('hex'),
    '146ef532a2405ceb99a90a4f616cfb74de84949b6787b9758389de5267d48e7d');
  const handler = /reveal:(B=>\{[^}]*?Zd\(a\.current\.editorState,\{[^}]+\}\)\})(?=,insertMarkdown:)/u.exec(source)?.[1];
  assert.ok(handler);
  const editorState = {};
  const reveal = runInNewContext(handler, {
    k: true, a: { current: { editorState } },
    Zd(editor, target) { editor.caret = { ...target }; return true; },
  });
  let item;
  let location;
  const session = createReviewSession({
    view: { reveal },
    display: { status() {}, index(index) { [item] = index.items; }, location(value) { location = value; } },
    mapping: {
      mapRange: (_block, range) => ({ blockId: range.blockId, from: range.start, to: range.end }),
      confirmCurrent: () => true,
      confirmCaret: (_snapshot, { range }) => editorState.caret.from === range.start && editorState.caret.to === range.start
        ? 'caret-located' : 'caret-mismatch',
    },
  });
  await session.receive({ blocks: [{ id: 'p', type: 'paragraph', text: '甲😀{++乙++}' }] });
  await session.locate(item.id);
  assert.deepEqual(editorState.caret, { blockId: 'p', from: 3, to: 3 });
  assert.equal(location, 'exact');
});

test('beta4 approval prepare-write acquires editing rights and respects true read-only state', { skip: !renderer }, async () => {
  const patched = patchRenderer(await readFile(renderer, 'utf8'), await bridgeSource());
  const handler = /reveal:(async B=>\{[\s\S]+?\})(?=,insertMarkdown:)/u.exec(patched)[1];
  for (const scenario of ['writable', 'locked', 'changed document', 'other extension']) {
    const state = { locked: scenario === 'locked', options: { readOnly: true }, document: { getBlock: () => true } };
    let activated = 0;
    let revealed = 0;
    const session = { activateSharedView: async () => {
      activated += 1;
      state.options.readOnly = false;
      if (scenario === 'changed document') state.document = {};
    } };
    const reveal = runInNewContext(handler, { k: true, S: scenario === 'other extension' ? 'another' : 'bug320.criticmarkup',
      y: { permissions: { document: 'write' } }, a: { current: { editorState: state, session } }, Zd: () => { revealed += 1; } });
    const response = await reveal({ blockId: 'p', from: 0, to: 0, prepareWrite: true });
    assert.equal(activated, ['locked', 'other extension'].includes(scenario) ? 0 : 1);
    assert.equal(revealed, ['locked', 'changed document'].includes(scenario) ? 0 : 1);
    if (revealed === 0) assert.equal(response, false);
  }
});

test('beta4 approval location restores the editor caret and flashes the verified range', { skip: !renderer }, async () => {
  const patched = patchRenderer(await readFile(renderer, 'utf8'), await bridgeSource());
  const handler = /reveal:(async B=>\{[\s\S]+?\})(?=,insertMarkdown:)/u.exec(patched)[1];
  const helper = patched.slice(patched.indexOf('const cmReviewRequests='), patched.indexOf('function DY(){'));
  for (const scenario of ['shared', 'locked', 'stale']) {
    const calls = [];
    const state = { locked: scenario === 'locked', options: { readOnly: true }, document: { getBlock: () => ({ text: '{++新增++}' }) } };
    const session = { activateSharedView: async () => {
      calls.push(['activate']);
      state.options.readOnly = false;
      if (scenario === 'stale') state.document = {};
    } };
    const reveal = runInNewContext(`${helper}\n(${handler})`, {
      k: true, S: 'bug320.criticmarkup', a: { current: { editorState: state, session } },
      Zd: (editor, target) => { calls.push(['caret', editor.options.readOnly, { ...target }]); return true; },
      il: (_, range) => calls.push(['flash', { ...range }]),
    });
    const result = await reveal({ blockId: 'p', from: 0, to: 0, reviewTo: 8 });
    if (scenario === 'stale') {
      assert.equal(result, false);
      assert.deepEqual(calls, [['activate']]);
      continue;
    }
    assert.equal(result, true);
    assert.deepEqual(calls, [
      ...(scenario === 'shared' ? [['activate']] : []),
      ['caret', scenario === 'locked', { blockId: 'p', from: 0, to: 0 }],
      ['flash', { blockId: 'p', from: 0, to: 8 }],
    ]);
  }
});

test('mark mode plans both decisions, same-block and cross-block edits, and preserves attached comments', () => {
  const addition = '{++新++}';
  const deletion = '{--旧--}';
  const substitution = '{~~旧~>新~~}';
  const discussion = `{>>${rootText}<<}{>>${replyText}<<}`;
  const history = '~~{++已处理++}~~';
  const p = { ...block(`${addition}${discussion} ${deletion} ${history}`), id: 'p' };
  const q = { ...block(`${addition} ${substitution} ${anchor}`), id: 'q' };
  const document = { ...documentFor({ p, q }), root: { children: [p, q] } };
  const row = (block, from, mark, change, suffix = '') => [change, { blockId: block.id, from, to: from + mark.length + suffix.length }];
  const rows = [
    row(p, 0, addition, { kind: 'addition', text: '新', comment: rootText }, `{>>${rootText}<<}`),
    row(p, p.text.indexOf(deletion), deletion, { kind: 'deletion', text: '旧' }),
    row(p, p.text.indexOf(history) + 2, history.slice(2, -2), { kind: 'addition', text: '已处理' }),
    row(q, 0, addition, { kind: 'addition', text: '新' }),
    row(q, q.text.indexOf(substitution), substitution, { kind: 'substitution', text: '旧', replacement: '新' }),
  ];
  const targets = rows.filter((_, index) => index !== 2);
  const projection = reviewProjection(document, rows);
  const editor = { document, options: {} };
  assert.deepEqual([...projection.revisions.keys()], targets);
  assert.equal(projection.handledRows.length, 1);
  assert.deepEqual(projection.revisionRows, targets);
  for (const [decision, addText, deleteText, replaceText] of [
    ['accept', '新', '~~{--旧--}~~', '~~{--旧--}~~新'],
    ['reject', '~~{++新++}~~', '旧', '旧~~{++新++}~~'],
  ]) {
    const edits = planNativeReviewResolution(editor, projection, targets, decision);
    assert.deepEqual(edits.map(({ blockId, text }) => [blockId, text]),
      [['q', replaceText], ['q', addText], ['p', deleteText], ['p', addText]]);
    for (const target of targets) {
      const [edit] = planNativeReviewResolution(editor, projection, [target], decision);
      assert.deepEqual(edit, edits.find(({ blockId, from }) => blockId === target[1].blockId && from === target[1].from));
    }
    const results = { p: p.text, q: q.text };
    for (const { blockId, from, to, expected, text } of edits) {
      const source = results[blockId];
      assert.equal(source.slice(from, to), expected);
      results[blockId] = source.slice(0, from) + text + source.slice(to);
    }
    assert.deepEqual(results, { p: `${addText}${discussion} ${deleteText} ${history}`, q: `${addText} ${replaceText} ${anchor}` });
  }
  const plan = (current, selected = targets) => planNativeReviewResolution(current, projection, selected, 'accept');
  assert.throws(() => plan(editor, [rows[2]]), /stale/);
  assert.throws(() => plan(editor, [rows[0], rows[0]]), /overlapping/);
  assert.throws(() => plan({ ...editor, options: { readOnly: true } }), /stale/);
  assert.throws(() => plan({ ...editor, sourceMode: true }), /stale/);
  assert.throws(() => plan({ ...editor, locked: true }), /stale/);
  assert.throws(() => plan({ ...editor, document: { ...document } }), /stale/);
  p.text += '!';
  assert.throws(() => plan(editor), /stale/);
  p.text = p.text.slice(0, -1);
  document.version++;
  assert.throws(() => plan(editor), /stale/);
});

test('beta4 enhanced review retains native comment actions and follows the revision setting', { skip: !renderer }, async () => {
  const patched = patchRenderer(await readFile(renderer, 'utf8'), await bridgeSource());
  const start = patched.indexOf('const cmNativePrototype=');
  const end = patched.indexOf('function OY(', start);
  const rows = threadedRows();
  const addition = '{++新增++}';
  const change = [{ kind: 'addition', text: '新增' }, { blockId: 'p', from: threaded.length, to: threaded.length + addition.length }];
  rows.push(change);
  const calls = [];
  const writes = [];
  const p = { ...block(threaded + addition), id: 'p' };
  const originalDocument = { ...documentFor({ p }), root: { children: [p] } };
  let readOnlyChanged;
  let sourceModeChanged;
  let subscribeEditability;
  const state = { options: { readOnly: false }, document: originalDocument,
    onReadOnlyChanged(listener) { readOnlyChanged = listener; return () => { readOnlyChanged = undefined; }; } };
  const session = { sourceMode: { subscribe(listener) { sourceModeChanged = listener; return () => { sourceModeChanged = undefined; }; } } };
  const context = { extensionSettings: {}, extensionStatus: 'active', defaultEnabled: true, applyWrites: false };
  const slots = [];
  let nextState;
  const useState = initial => {
    const index = nextState++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], value => { slots[index] = value; }];
  };
  const registry = { subscribe() {}, snapshot: () => ({ extensions: [{ id: 'bug320.criticmarkup', status: context.extensionStatus }] }),
    settings: () => ({ nativeReviewEnhancementEnabled: context.defaultEnabled }) };
  const render = () => {
    nextState = 0;
    return runInNewContext(`${patched.slice(start, end)}\nconst page=DY();page.type(page)`, {
      s: jsx, L: name => name === 'Review' ? '审阅' : name,
      Ln: () => ({ session }), ga: () => ({ document: state.document, editorState: state }),
      la: class { serializeExact() { return p.text; } },
      Rt: key => [key === 'extensions.settings' ? context.extensionSettings : true], pa: () => rows, RY: () => [], LY: items => `summary:${items.length}`,
      f: { useCallback: fn => fn, useMemo: fn => fn(), useState, useSyncExternalStore: (subscribe, read) => {
        if (subscribe !== registry.subscribe) subscribeEditability = subscribe;
        return read();
      } },
      $i: registry, il: (_, anchor) => calls.push(['native-locate', anchor]),
      Zd: (_, anchor) => calls.push(['locate', anchor]), AY: (_, anchors, accepted) => calls.push(['resolve', [...anchors], accepted]),
      wi: (range, text, origin) => ({ range, text, origin }), ti: { Command: 'command' },
      yt: { shared: { transition: (editor, commit) => { assert.equal(editor, state); commit(); } } },
      Yt: { shared: { applyDelta: deltas => {
        writes.push(Array.from(deltas, delta => delta.text));
        if (!context.applyWrites) return;
        for (const { range, text, origin } of deltas) {
          assert.equal(origin, 'command');
          assert.equal(range.anchor.blockId, 'p');
          assert.equal(range.focus.blockId, 'p');
          p.text = p.text.slice(0, range.anchor.offset) + text + p.text.slice(range.focus.offset);
        }
        originalDocument.version++;
      } } },
      OY: () => null, Dd: () => null, bi: () => null, Vr: () => null, zk: item => ['addition', 'deletion', 'substitution'].includes(item.kind),
      NY: { highlight: 'Highlighted', comment: 'Note', addition: 'Inserted', deletion: 'Deleted', substitution: 'Replaced' },
    });
  };
  const list = [...descendants(render())];
  const dock = list.find(el => el.className === 'cm-native-review-dock');
  assert.equal(dock.children[0].className, 'wb-spelling-header');
  const toolbar = dock.children[1];
  const buttons = [...descendants(toolbar.type(toolbar))].filter(el => el.type === 'button');
  assert.deepEqual(Array.from(buttons, el => el['aria-label']), ['插入', '删除', '替换', '高亮', '批注']);
  const toolbarDisabled = () => {
    const current = [...descendants(render())].find(el => el.type?.name === 'NativeReviewToolbar');
    return [...descendants(current.type(current))].find(el => el['aria-label'] === '插入').disabled;
  };
  state.options.readOnly = true;
  assert.equal(toolbarDisabled(), true);
  const toolbarUpdates = [];
  const unsubscribe = subscribeEditability(() => toolbarUpdates.push(toolbarDisabled()));
  state.options.readOnly = false;
  readOnlyChanged();
  state.sourceMode = true;
  sourceModeChanged();
  state.sourceMode = false;
  sourceModeChanged();
  assert.deepEqual(toolbarUpdates, [false, true, false]);
  unsubscribe();
  assert.equal(readOnlyChanged, undefined);
  assert.equal(sourceModeChanged, undefined);
  const li = list.filter(el => el.type === 'li');
  assert.equal(li.length, 2);
  const headings = li.map(row => row.children[0]);
  assert.deepEqual(headings.map(heading => heading.children[0].children), ['#1', '#2']);
  assert(headings.every(heading => heading.children[1].className === 'wb-review-kind'));
  assert.equal(headings.flatMap(heading => [...descendants(heading)]).filter(el => el.className === 'cm-native-review-icon').length, 2);
  const search = elements => elements.find(el => el.type === 'search' && el['aria-label'] === '搜索审阅项');
  const filter = (elements, name) => elements.find(el => el['data-filter'] === name);
  const stateOfList = () => [...descendants(render())];
  const visibleCards = elements => elements.filter(el => el.className === 'wb-review-row' && !el.hidden);
  assert.deepEqual(list.filter(el => el['data-filter']).map(el => el.children[1]), ['全部', '修订', '评论', '高亮', '已处理']);
  assert.equal(filter(list, 'all')['aria-pressed'], true);
  assert.deepEqual(list.filter(el => el.className === 'cm-native-review-line').map(el => el.children), ['第 1 行', '第 1 行']);
  const thread = list.find(el => el.type?.name === 'NativeReviewComment');
  const nested = [...descendants(thread.type(thread))];
  assert(nested.some(el => el.type === 'summary' && el.children === '1 条回复'));
  li[0].onClick({});
  assert(!nested.some(el => el.type === 'button' && el['aria-label'] === '定位批注'));
  const surface = { ownerDocument: { getSelection: () => null } };
  const clickReply = (row, stopPropagation = () => {}) =>
    row.onClick({ currentTarget: surface, target: { closest: () => surface }, stopPropagation });
  let stopped = false;
  clickReply(nested.find(el => el['data-review-locate'] === ''), () => { stopped = true; });
  assert(stopped);
  li[1].onClick({});
  list.find(el => el.type === 'button' && el.children === 'Reject All').onClick({});
  const action = [...descendants(li[0])].find(el => el.type.name === 'cmNativeReviewActions');
  const nestedAction = nested.find(el => el.type?.name === 'cmNativeReviewActions');
  assert.equal(action.type(action).children[0]['aria-label'], '编辑批注');
  assert.equal(nestedAction.type(nestedAction).children[0], null);
  for (const controls of [action, nestedAction]) {
    const rendered = controls.type(controls);
    assert.equal(rendered.children[1]['aria-label'], '回复');
    assert.equal(rendered.children[2]['aria-label'], 'Resolve');
  }
  action.onResolve(true);
  nestedAction.onResolve(true);
  const replyCaret = rows[1][1].from;
  assert.deepEqual(calls.slice(0, 6).map(([action, target]) => [action, { ...target }]), [
    ['locate', { blockId: 'p', from: 0, to: 0 }],
    ['native-locate', { blockId: 'p', from: 0, to: anchor.length }],
    ['locate', { blockId: 'p', from: replyCaret, to: replyCaret }],
    ['native-locate', rows[1][1]],
    ['locate', { blockId: 'p', from: threaded.length, to: threaded.length }],
    ['native-locate', change[1]],
  ]);
  assert.deepEqual(calls.slice(6), [['resolve', [change[1]], false], ['resolve', [rows[0][1]], true], ['resolve', [rows[1][1]], true]]);
  assert.deepEqual(writes, []);

  const beforeQuery = calls.length;
  action.type(action).children[1].onClick({ stopPropagation() {}, currentTarget: {} });
  search(list).onChange({ currentTarget: { value: '人民币 周宁' } });
  let filtered = stateOfList();
  assert.equal(visibleCards(filtered).length, 1);
  assert.equal(visibleCards(filtered)[0].children[0].children[0].children, '#1');
  filter(filtered, 'revision').onClick();
  filtered = stateOfList();
  assert.equal(visibleCards(filtered).length, 0);
  assert.equal(filtered.find(el => el.className === 'wb-review-row').hidden, true);
  assert(filtered.some(el => el.children === '没有匹配的审阅项。'));
  assert.equal(filtered.find(el => el.className === 'wb-spelling-summary').children, 'summary:3');
  assert.equal(calls.length, beforeQuery);
  filtered.find(el => el.children === 'Accept All').onClick({});
  context.extensionSettings = { 'bug320.criticmarkup': { resolutionMode: 'mark' } };
  assert.deepEqual(writes, []);
  assert.deepEqual(calls.slice(beforeQuery), [['resolve', [change[1]], true]]);
  stateOfList().find(el => el.children === 'Reject All').onClick({});
  assert.deepEqual(writes, [['~~{++新增++}~~']]);
  assert.equal(calls.length, beforeQuery + 1);
  let inputFocused = false;
  filtered.find(el => el['aria-label'] === '清除搜索').onClick({ currentTarget: { previousElementSibling: { focus() { inputFocused = true; } } } });
  filtered = stateOfList();
  assert(inputFocused);
  assert.equal(search(filtered).value, '');
  assert.equal(filter(filtered, 'revision')['aria-pressed'], true);
  assert.equal(visibleCards(filtered)[0].children[0].children[0].children, '#2');
  filter(filtered, 'comment').onClick();
  filtered = stateOfList();
  const resumed = filtered.find(el => el.type?.name === 'NativeReviewComment');
  assert([...descendants(resumed.type(resumed))].some(el => el.type === 'form'));
  search(filtered).onChange({ currentTarget: { value: '人民币' } });
  state.document = { ...originalDocument };
  filtered = stateOfList();
  assert.equal(search(filtered).value, '');
  assert.equal(filter(filtered, 'all')['aria-pressed'], true);
  state.document = originalDocument;
  assert.equal(search(stateOfList()).value, '');
  slots.length = 0;

  context.extensionSettings = { 'bug320.criticmarkup': { nativeReviewEnhancementEnabled: false } };
  const originalRows = [...descendants(render())];
  assert(!originalRows.some(el => el.className?.startsWith('cm-native')));
  assert.equal(originalRows.filter(el => el.type === 'li').length, rows.length);
  originalRows.find(el => el.type === 'li').onClick({});
  assert.deepEqual(calls.at(-1), ['native-locate', rows[0][1]]);
  const beforeOriginal = writes.length;
  originalRows.find(el => el.children === 'Reject All').onClick();
  assert.deepEqual(calls.at(-1), ['resolve', [change[1]], false]);
  assert.equal(writes.length, beforeOriginal);

  context.extensionSettings['bug320.criticmarkup'].nativeReviewEnhancementEnabled = true;
  for (const status of ['disabled', 'needs-consent', undefined]) {
    context.extensionStatus = status;
    assert(![...descendants(render())].some(el => el.className === 'cm-native-review-dock'));
  }
  context.extensionStatus = 'active';
  assert([...descendants(render())].some(el => el.className === 'cm-native-review-dock'));

  p.text = '{>>首条<<}{>>次条<<}{>>末条<<}';
  rows.splice(0, rows.length, ...['首条', '次条', '末条'].map(body => commentRow(body, p.text)));
  const grouped = [...descendants(render())];
  assert.equal(grouped.filter(el => el.className === 'wb-review-row').length, 1);
  assert.equal(grouped.find(el => el.type === 'summary').children, '2 条对首条批注的回复');
  clickReply(grouped.find(el => el['data-review-locate'] === ''));
  assert.equal(calls.at(-1)[0], 'native-locate');
  assert.deepEqual({ ...calls.at(-1)[1] }, rows[1][1]);
  const [secondAction, thirdAction] = [...descendants(grouped.find(el => el.type === 'details'))]
    .filter(el => el.type?.name === 'cmNativeReviewActions');
  secondAction.onResolve(true);
  thirdAction.onResolve(true);
  assert.deepEqual(calls.slice(-2), [['resolve', [rows[1][1]], true], ['resolve', [rows[2][1]], true]]);

  p.text = `${anchor}{>>甲<<}{>>乙<<}{>>丙<<}`;
  const attached = [{ kind: 'highlight', text: '合同', comment: '甲' }, { blockId: 'p', from: 0, to: anchor.length + '{>>甲<<}'.length }];
  rows.splice(0, rows.length, attached, commentRow('乙', p.text), commentRow('丙', p.text));
  const [highlightComment] = visibleCards(stateOfList());
  assert.equal(highlightComment['data-kind'], 'comment');
  assert.equal(highlightComment['data-highlight-comment'], '');
  assert([...descendants(highlightComment)].some(el => el.className === 'wb-review-kind' && el.children[1] === '评论'));
  assert([...descendants(highlightComment)].some(el => el.kind === 'highlight' && el.text === '合同'));
  const peers = [...descendants(highlightComment)].find(el => el['aria-label'] === '对高亮的批注');
  assert.equal(peers.className, grouped.find(el => el.type === 'ol').className);
  assert.equal(peers.children.length, 3);
  assert(![...descendants(peers)].some(el => el.type === 'button' && el['aria-label'] === '定位批注'));
  const directReply = peers.children[1];
  assert.equal(directReply.tabIndex, 0);
  const beforeControls = calls.length;
  directReply.onClick({ currentTarget: surface, target: { closest: () => ({}) } });
  assert.equal(calls.length, beforeControls);
  directReply.onClick({ currentTarget: surface, target: { closest: () => surface }, stopPropagation() {} });
  assert.deepEqual({ ...calls.at(-1)[1] }, rows[1][1]);
  peers.children[2].onKeyDown({ key: 'Enter', currentTarget: surface, target: surface, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual({ ...calls.at(-1)[1] }, rows[2][1]);
  p.text = p.text.replace('乙', '新');
  const beforeStaleClick = calls.length;
  clickReply(directReply);
  assert.equal(calls.length, beforeStaleClick);

  const promoted = 'rc-next|Ada||NOTE[mid=m-root]: 乙';
  const nestedReply = 'rc-next|Ada||REPLY[mid=m-next;to=m-root]: 乙的回复';
  p.text = `${anchor}{>>甲<<}{>>${promoted}<<}{>>${nestedReply}<<}{>>丙<<}`;
  rows.splice(0, rows.length, attached, commentRow(promoted, p.text), commentRow(nestedReply, p.text), commentRow('丙', p.text));
  const withReply = [...descendants(render())];
  assert.equal(withReply.filter(el => el.className === 'wb-review-row').length, 1);
  const attachments = withReply.find(el => el['aria-label'] === '对高亮的批注');
  assert.deepEqual(Array.from(attachments.children, row => row.children[0]?.view?.message.body ?? row.children.view.message.body), ['甲', '乙', '丙']);
  const promotedThread = attachments.children[1].children[0];
  const promotedContent = [...descendants(promotedThread.type(promotedThread))];
  assert(promotedContent.some(el => el.className === 'cm-native-comment-body' && el.children === '乙的回复'));
  clickReply(promotedContent.find(el => el['data-review-locate'] === ''));
  assert.deepEqual({ ...calls.at(-1)[1] }, rows[2][1]);

  rows.length = 0;
  p.text = '==仅有高亮==[^a]';
  originalDocument.root.children.push({ id: 'a', type: 'def_footnote', text: '[^a]: 脚注内容' });
  const onlyFootnote = [...descendants(render())];
  const footnoteCard = onlyFootnote.find(el => el.className === 'wb-review-row');
  assert(footnoteCard);
  assert(onlyFootnote.some(el => el.children === '脚注内容' || el.children?.includes?.('脚注内容')));
  assert(onlyFootnote.some(el => el.children === '#1'));
  assert(![...descendants(footnoteCard)].some(el => el.type?.name === 'cmNativeReviewActions'));
  assert(footnoteCard.children.some(el => el?.className === 'wb-review-actions cm-native-review-readonly' && el.children === '只读'));
  assert(!onlyFootnote.some(el => el.children === 'Accept All'));
  footnoteCard.onClick({});
  assert.deepEqual(calls.slice(-2).map(([action, range]) => [action, { ...range }]), [
    ['locate', { blockId: 'p', from: 0, to: 0 }],
    ['native-locate', { blockId: 'p', from: 0, to: 8 }],
  ]);
  originalDocument.root.children.push({ id: 'duplicate', type: 'def_footnote', text: '[^A]: 重复定义' });
  assert(![...descendants(render())].some(el => el.className === 'wb-review-row'));
  originalDocument.root.children.pop();
  context.extensionSettings['bug320.criticmarkup'].footnoteCommentsEnabled = false;
  assert(!stateOfList().some(el => el.className === 'wb-review-row'));

  p.text = '~~{>>NOTE: 已确认<<}~~';
  filter(stateOfList(), 'handled').onClick();
  const [handledCard] = visibleCards(stateOfList());
  const handledElements = [...descendants(handledCard)];
  assert(handledElements.some(el => el.type === 's' && el.children === '已确认'));
  assert(handledElements.some(el => el.className === 'wb-review-actions cm-native-review-readonly' && el.children === '已处理'));
  assert(!handledElements.some(el => el.type === 'button'));
  handledCard.onClick({});
  assert.deepEqual(calls.slice(-2).map(([action, range]) => [action, { ...range }]), [
    ['locate', { blockId: 'p', from: 2, to: 2 }],
    ['native-locate', { blockId: 'p', from: 2, to: p.text.length - 2 }],
  ]);

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 7, 9).toISOString();
  const old = '2001-02-03T09:08:07';
  const timedComment = `rc-clock|Ada|${old}|NOTE: 旧批注`;
  const timedReply = `rc-clock|林宁|${today}|REPLY: 今日回复`;
  const untimedReply = 'rc-clock|Ada||REPLY: 无时间回复';
  p.text = `{>>${timedComment}<<}{>>${timedReply}<<}{>>${untimedReply}<<}`;
  rows.push(...[timedComment, timedReply, untimedReply].map(text => commentRow(text, p.text)));
  filter(stateOfList(), 'all').onClick();
  const times = elements => elements.filter(el => el.type === 'time').map(el => [el.children, el.title]);
  const pendingTimes = () => {
    const component = stateOfList().find(el => el.type?.name === 'NativeReviewComment');
    return times([...descendants(component.type(component))]);
  };
  assert.deepEqual(pendingTimes(), [['20010203 09:08', old], ['00:07', today]]);
  Object.assign(context.extensionSettings['bug320.criticmarkup'], {
    commentTodayTimeFormat: 'HH:mm:ss', commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss',
  });
  assert.deepEqual(pendingTimes(), [['03/02/2001 09:08:07', old], ['00:07:09', today]]);
  p.text = `~~${p.text}~~`;
  rows.length = 0;
  filter(stateOfList(), 'handled').onClick();
  assert.deepEqual(times(stateOfList()), [['03/02/2001 09:08:07', old], ['00:07:09', today]]);

  context.applyWrites = true;
  context.extensionSettings['bug320.criticmarkup'].resolutionMode = 'mark';
  p.text = '{++A++} {~~old --} text~>new~~}';
  originalDocument.version++;
  const conflicting = { kind: 'substitution', text: 'old --} text', replacement: 'new' };
  rows.push([{ kind: 'addition', text: 'A' }, { blockId: 'p', from: 0, to: 7 }],
    [conflicting, { blockId: 'p', from: 8, to: p.text.length }]);
  const bulk = label => stateOfList().find(el => el.children === label).onClick;
  const beforeConflict = writes.length;
  bulk('Accept All')();
  assert.equal(writes.length, beforeConflict);
  assert.equal(p.text, '{++A++} {~~old --} text~>new~~}');
  assert(stateOfList().some(el => el.className === 'cm-native-review-feedback' && el.role === 'status'));

  filter(stateOfList(), 'revision').onClick();
  const single = stateOfList().find(el => el.type?.name === 'cmNativeReviewActions' && el.change);
  single.onResolve(false);
  assert.equal(p.text, '~~{++A++}~~ {~~old --} text~>new~~}');
  assert.equal(writes.length, beforeConflict + 1);
  single.onResolve(false);
  assert.equal(writes.length, beforeConflict + 1);
  filter(stateOfList(), 'handled').onClick();
  assert.equal(visibleCards(stateOfList()).length, 1);

  p.text = '{++A++}{>>note<<} {--B--}';
  originalDocument.version++;
  const attachedRevision = [{ kind: 'addition', text: 'A', comment: 'note' }, { blockId: 'p', from: 0, to: 17 }];
  const deletion = [{ kind: 'deletion', text: 'B' }, { blockId: 'p', from: 18, to: 25 }];
  rows.splice(0, rows.length, attachedRevision, deletion);
  filter(stateOfList(), 'revision').onClick();
  const singleButton = label => {
    const controls = stateOfList().find(el => el.type?.name === 'cmNativeReviewActions' && el.change);
    return [...descendants(controls.type(controls))].find(el => el['aria-label'] === label);
  };
  const click = button => button.onClick({ stopPropagation() {} });
  const settings = context.extensionSettings['bug320.criticmarkup'];
  for (const mode of ['modify', 'invalid', undefined]) {
    settings.resolutionMode = mode;
    for (const label of ['Accept', 'Reject']) {
      const button = singleButton(label);
      assert.equal(button.className, 'wb-attachments-row-action');
      assert.equal(button['data-resolution-mode'], 'modify');
      assert.equal(button['data-tooltip'], label);
      click(button);
    }
    bulk('Accept All')();
    bulk('Reject All')();
    assert.deepEqual(calls.slice(-4), [
      ['resolve', [attachedRevision[1]], true], ['resolve', [attachedRevision[1]], false],
      ['resolve', [attachedRevision[1], deletion[1]], true], ['resolve', [attachedRevision[1], deletion[1]], false],
    ]);
    assert.equal(writes.length, beforeConflict + 1);
  }
  const beforeMark = calls.length;
  settings.resolutionMode = 'mark';
  for (const label of ['接受（标记模式）', '拒绝（标记模式）']) {
    const button = singleButton(label);
    assert.equal(button.className, 'wb-attachments-row-action');
    assert.equal(button['data-resolution-mode'], 'mark');
    assert.equal(button['data-tooltip'], label);
  }
  bulk('Accept All')();
  assert.deepEqual(writes.at(-1), ['~~{--B--}~~', 'A']);
  assert.equal(writes.length, beforeConflict + 2);
  assert.equal(calls.length, beforeMark);
  assert.equal(p.text, 'A{>>note<<} ~~{--B--}~~');
});
