import { commentTimeFormats, formatCommentTime } from '../../extension/views/comment-time.js';
import { captureSelection, editMessages, makeEdit } from '../../extension/views/edit.js';
import { indexDocument } from '../../extension/views/review-index.js';
import { isTableBlock } from '../../extension/views/markdown.js';
import { matchesReviewTerms, reviewSearchTerms, reviewSearchText } from '../../extension/views/panel-query.js';
import { commentDisplayGroups, reviewLocateHandlers } from '../../extension/views/panel-thread.js';
import { isRevisionKind, resolveTokenEdit, validateEdits } from '../../extension/views/resolution.js';
import { isReadOnlyCommentItem, tokensFromItems } from '../../extension/views/tokens.js';
import { mapSourceLines, sourceLineForAnchor } from '../../extension/views/source-lines.js';
import { normalizeBlocks } from '../../extension/views/snapshot.js';
import { buildThreadMarkupWithReply, newMessageId, newThreadId, rewriteIndexedComment, SELECTABLE_TYPE_TAGS, validateMeta, validateThreadAppend } from '../../extension/views/thread.js';

const chineseCommentTypes = { ASK: '提问', EDIT: '修改建议', PRAISE: '赞赏', NOTE: '备注' };

function reviewTypeSelect(jsx, chinese, caption, defaultType, options = SELECTABLE_TYPE_TAGS) {
  return jsx.jsx('select', { name: 'commentType', 'aria-label': caption, defaultValue: defaultType, children: options.map(type =>
    jsx.jsx('option', { value: type, children: chinese && Object.hasOwn(chineseCommentTypes, type)
      ? `${chineseCommentTypes[type]} (${type})` : type || (chinese ? '未分类' : 'Unclassified') }, type)) });
}

function reviewTypeField(jsx, chinese, caption, defaultType, options) {
  return jsx.jsxs('label', { className: 'cm-native-review-type-field', children: [
    jsx.jsx('span', { children: caption }),
    reviewTypeSelect(jsx, chinese, caption, defaultType, options),
  ] });
}

const tools = [
  ['addition', 'Insert', '插入', 'M5 12h14M12 5v14'],
  ['deletion', 'Delete', '删除', 'M5 12h14'],
  ['substitution', 'Replace', '替换', 'M14 3h7v7h-7zM3 14h7v7H3zM6 10V5a2 2 0 0 1 2-2h2M3 7l3 3 3-3'],
  ['highlight', 'Highlight', '高亮', 'm9 11-6 6v3h9l3-3m7-5-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4'],
  ['comment', 'Comment', '批注', 'M21 5v11a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z'],
];

function documentBlocks(document) {
  const blocks = [];
  function visit(block, parent) {
    blocks.push({ id: block.id, type: block.type, text: block.text, parent });
    for (const child of block.children ?? []) visit(child, block.id);
  }
  for (const block of document.root?.children ?? []) visit(block);
  return blocks;
}

export function reviewLines(document, rows, serialize) {
  if (!rows.length || !document.root) return new Map();
  const blocks = documentBlocks(document).filter(block => typeof block.text === 'string')
    .map(({ id, type, text, parent }) => ({ blockId: id, kind: type, source: text, parent }));
  const byId = new Map(blocks.map(block => [block.blockId, block]));
  const starts = new Map(mapSourceLines(serialize(document), blocks, new Set(rows.map(([, range]) => range.blockId))));
  const lines = new Map();
  for (const [, range] of rows) {
    const block = byId.get(range.blockId);
    if (!block) continue;
    const { blockId, from: start, to: end } = range;
    const line = sourceLineForAnchor(starts, block, { range: { blockId, start, end }, expectedText: block.source.slice(start, end) });
    if (line !== undefined) lines.set(range, line);
  }
  return lines;
}

// Use the primary mark's range even when the native row includes a comment.
export function reviewSourceRange(document, [change, { blockId, from, to }]) {
  const source = document.getBlock(blockId)?.text;
  if (typeof source !== 'string') return null;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to > source.length) {
    return change.footnote || change.handled ? null : { blockId, from: -1, to: -1 };
  }
  if ((change.footnote || change.handled) && source.slice(from, to) !== change.expectedText) return null;
  let end = to;
  if (change.expectedText === undefined && typeof change.comment === 'string') {
    const note = `{>>${change.comment}<<}`;
    const noteStart = to - note.length;
    if (noteStart > from && source.slice(noteStart, to) === note) end = noteStart;
  }
  return { blockId, from, to: end };
}

export function locateNativeComment(document, row, reveal) {
  const [change, { blockId, from, to }] = row;
  const source = document.getBlock(blockId)?.text;
  if (change.kind !== 'comment' || typeof source !== 'string' ||
      source.slice(from, to) !== `{>>${change.text}<<}`) return;
  reveal({ blockId, from, to });
}

const nativeReviewFilters = [
  ['all', 'All', '全部', 'm3 7 9-4 9 4-9 4-9-4Zm0 5 9 4 9-4M3 17l9 4 9-4'],
  ['revision', 'Revisions', '修订', tools[2][3]],
  ['comment', 'Comments', '评论', tools[4][3]],
  ['highlight', 'Highlights', '高亮', tools[3][3]],
  ['handled', 'Handled', '已处理', 'm2 12 4 4 8-8m-3 8 3 3 8-8'],
];

function reviewIcon(jsx, kind, path = tools.find(([id]) => id === kind)?.[3]) {
  return !path ? null : jsx.jsx('svg', {
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    className: 'cm-native-review-icon', children: jsx.jsx('path', { d: path }),
  });
}

export function renderNativeReviewSearch(jsx, translate, query, filter, setQuery, setFilter) {
  const chinese = translate('Review') === '审阅';
  const label = chinese ? '搜索审阅项' : 'Search review items';
  const clear = chinese ? '清除搜索' : 'Clear search';
  return jsx.jsxs('div', { className: 'cm-native-review-search', role: 'search', 'aria-label': label, children: [
    jsx.jsxs('div', { className: 'cm-native-review-query', children: [
      jsx.jsx('input', { type: 'search', value: query, 'aria-label': label, placeholder: label,
        onChange: event => setQuery(event.currentTarget.value) }),
      query && jsx.jsx('button', { type: 'button', 'aria-label': clear, title: clear, onClick: event => {
        event.currentTarget.previousElementSibling.focus();
        setQuery('');
      }, children: '×' }),
    ] }),
    jsx.jsx('div', { className: 'cm-native-review-filters', role: 'group', 'aria-label': chinese ? '筛选审阅项' : 'Filter review items',
      children: nativeReviewFilters.map(([kind, english, localized, path]) => jsx.jsxs('button', { type: 'button',
        'data-filter': kind, 'aria-pressed': filter === kind, onClick: () => setFilter(kind),
        children: [reviewIcon(jsx, kind, path), chinese ? localized : english] }, kind)) }),
  ] });
}

export function renderKind(jsx, translate, kind, label, line, number) {
  const chinese = translate('Review') === '审阅';
  return jsx.jsxs('span', { className: 'cm-native-review-heading', children: [
    number === undefined ? null : jsx.jsx('span', { className: 'cm-native-review-number', children: `#${number}` }),
    jsx.jsxs('span', { className: 'wb-review-kind', children: [reviewIcon(jsx, kind), label] }),
    line === undefined ? null : jsx.jsx('span', {
      className: 'cm-native-review-line', children: chinese ? `第 ${line} 行` : `Line ${line}`,
    }),
  ] });
}

export function captureReviewEdit(editor, action) {
  if (editor.options.readOnly || editor.sourceMode) throw new Error('excluded');
  const { document, selection } = editor;
  const anchor = selection?.anchor;
  const focus = selection?.focus;
  const sameBlock = anchor && focus && anchor.blockId === focus.blockId;
  const block = sameBlock ? document.getBlock(anchor.blockId) : undefined;
  const markdown = typeof block?.text === 'string'
    ? block.text.slice(Math.min(anchor.offset, focus.offset), Math.max(anchor.offset, focus.offset)) : undefined;
  return { document, version: document.version, action,
    target: captureSelection(documentBlocks(document), { anchor, focus, markdown }, action) };
}

export function applyReviewEdit(editor, pending, input, settings, replace) {
  const { document, version, target, action } = pending;
  if (editor.options.readOnly || editor.sourceMode || editor.document !== document || document.version !== version ||
      document.getBlock(target.block.blockId)?.text !== target.block.source) throw new Error('stale');
  const { markup } = makeEdit(target, action, input, settings);
  if (!replace(markup, target.range)) throw new Error('write-not-observed');
}

export function createReviewToolbar(jsx, react) {
  return function NativeReviewToolbar({ editor, translate, write, settings }) {
    const [draft, setDraft] = react.useState(null);
    const [feedback, setFeedback] = react.useState(null);
    const chinese = translate('Review') === '审阅';
    const readonly = editor.options.readOnly || Boolean(editor.sourceMode);
    const active = draft && draft.document === editor.document && draft.version === editor.document.version ? draft : null;
    const report = error => setFeedback({ document: editor.document, code: error.message });
    function begin(action) {
      setFeedback(null);
      setDraft(null);
      try {
        const pending = captureReviewEdit(editor, action);
        if (action === 'comment' || action === 'substitution') setDraft(pending);
        else applyReviewEdit(editor, pending, '', settings(), write);
      } catch (error) { report(error); }
    }
    function submit(event) {
      event.preventDefault();
      try {
        const fields = event.currentTarget.elements;
        const defaults = settings();
        const commentType = fields.commentType?.value ?? defaults.commentType;
        applyReviewEdit(editor, active, fields.note.value, { ...defaults, commentType }, write);
        setDraft(null);
        setFeedback(null);
      } catch (error) { report(error); }
    }
    const isComment = active?.action === 'comment';
    const inputLabel = isComment ? (chinese ? '批注内容' : 'Comment text') : (chinese ? '替换为' : 'Replacement text');
    const defaultType = isComment ? settings().commentType?.trim() || 'NOTE' : undefined;
    const commentTypes = isComment && !SELECTABLE_TYPE_TAGS.includes(defaultType)
      ? [...SELECTABLE_TYPE_TAGS, defaultType] : SELECTABLE_TYPE_TAGS;
    const errorCode = feedback?.document === editor.document ? feedback?.code : null;
    return jsx.jsxs('div', { className: 'cm-native-review-controls', children: [
      jsx.jsx('div', { className: 'cm-native-review-tools', role: 'group', 'aria-label': chinese ? '添加审阅标记' : 'Add review marks',
        children: tools.map(([id, english, localized]) => {
          const label = chinese ? localized : english;
          return jsx.jsx('button', { type: 'button', disabled: readonly, title: label, 'aria-label': label, 'data-kind': id,
            'aria-expanded': id === 'comment' || id === 'substitution' ? active?.action === id : undefined,
            onMouseDown: event => event.preventDefault(), onClick: () => begin(id), children: reviewIcon(jsx, id) }, id);
        }) }),
      active && !readonly ? jsx.jsxs('form', { className: 'cm-native-review-input', onSubmit: submit,
        onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); setDraft(null); setFeedback(null); } }, children: [
          isComment ? reviewTypeField(jsx, chinese, chinese ? '批注类型' : 'Comment type', defaultType, commentTypes) : null,
          jsx.jsxs('label', { className: 'cm-native-review-content-field', children: [
            jsx.jsx('span', { children: inputLabel }),
            jsx.jsx(isComment ? 'textarea' : 'input', { name: 'note', autoFocus: true, rows: isComment ? 3 : undefined }),
          ] }),
          jsx.jsxs('div', { className: 'cm-native-review-form-actions', children: [
            jsx.jsx('button', { type: 'button', onClick: () => { setDraft(null); setFeedback(null); }, children: chinese ? '取消' : 'Cancel' }),
            jsx.jsx('button', { type: 'submit', children: isComment ? (chinese ? '添加批注' : 'Add comment') : (chinese ? '确认替换' : 'Replace') }),
          ] }),
        ] }, active.action) : null,
      errorCode ? jsx.jsx('div', { className: 'cm-native-review-feedback', role: 'status',
        children: chinese ? (editMessages[errorCode] ?? editMessages.failed) : 'Could not apply the mark. Check the editor selection and try again.' }) : null,
    ] });
  };
}

function attachedCommentStart(document, [change, { blockId, from, to }]) {
  if (change.kind === 'comment' || change.footnote || typeof change.comment !== 'string') return undefined;
  const markup = `{>>${change.comment}<<}`;
  const start = to - markup.length;
  if (start > from && document.getBlock(blockId)?.text?.slice(start, to) === markup) return start;
}

function indexedReviewRanges(index) {
  const blocks = new Map();
  function record(range, section, handled) {
    if (!blocks.has(range.blockId)) blocks.set(range.blockId, new Map());
    blocks.get(range.blockId).set(range.start, { end: range.end, section, handled });
  }
  for (const item of index?.items ?? []) {
    if (item.kind !== 'comment' || item.anchorIsHighlight) {
      record(item.anchor.range, item.section, Boolean(item.outerRange));
    }
    for (const thread of item.threads) {
      const messages = [thread.first, ...thread.replies];
      const handled = messages.every(message => message.reviewWrapped);
      for (const message of messages) {
        if (message.format !== 'footnote') record(message.range, item.section, handled);
      }
    }
  }
  return (blockId, from, to) => {
    const info = blocks.get(blockId)?.get(from);
    return info?.end === to ? info : undefined;
  };
}

function handledReviewRows(document, index, numbers, views) {
  const rows = [];
  function makeRow(change, { blockId, start: from, end: to }) {
    const expectedText = document.getBlock(blockId)?.text?.slice(from, to);
    return [{ ...change, handled: true, expectedText }, { blockId, from, to }];
  }
  for (const item of index?.items ?? []) {
    const groups = item.threads.filter(({ first, replies }) => [first, ...replies].every(message => message.reviewWrapped));
    if (item.kind === 'comment' ? !groups.length : !item.reviewWrapped) continue;
    const highlight = item.anchorIsHighlight;
    const first = groups[0]?.first;
    const row = makeRow({
      kind: highlight ? 'highlight' : item.kind,
      text: item.anchorText ?? item.oldText ?? item.newText ?? first?.body,
      replacement: item.newText,
      comment: highlight ? first.body : undefined,
      section: item.section,
    }, item.kind === 'comment' && !highlight ? first.range : item.anchor.range);
    numbers.set(row, rows.length + 1);
    rows.push(row);
    if (!first) continue;
    const entries = groups.map(({ first: message, replies }) => ({ message, replies,
      replyRows: replies.map(reply => makeRow({ kind: 'comment', text: reply.body }, reply.range)) }));
    const [head, ...companions] = entries;
    views.set(row, { ...head, highlight, companions: companions.map(view => ({ view,
      row: makeRow({ kind: 'comment', text: view.message.body }, view.message.range) })) });
  }
  return rows;
}

const nativeReviewKindLabels = {
  addition: ['插入', '新增', 'inserted'], deletion: ['删除', 'deleted'], substitution: ['替换', 'replaced'],
  highlight: ['高亮', 'highlighted'], comment: ['评论', 'note'],
};

function nativeReviewSearchEntry(change, view, section) {
  const hasComment = change.kind === 'comment' || typeof change.comment === 'string';
  const messages = view ? [view, ...(view.companions ?? []).map(entry => entry.view)]
    .flatMap(({ message, replies }) => [message, ...replies]) : [];
  const fields = [section, change.kind, ...(nativeReviewKindLabels[change.kind] ?? []), change.replacement];
  if (change.kind !== 'comment' || !view) fields.push(change.text);
  if (!view) fields.push(change.comment);
  if (hasComment) fields.push('批注', '评论', 'comment');
  if (isRevisionKind(change.kind)) fields.push('修订', 'revision');
  if (change.handled) fields.push('已处理', 'handled');
  for (const { body, author, type, replyCategory } of messages) {
    fields.push(body, author, type, replyCategory, chineseCommentTypes[type], chineseCommentTypes[replyCategory]);
    if (type === 'REPLY') fields.push('回复');
  }
  return { change, searchText: reviewSearchText(fields), hasComment };
}

export function selectNativeReviewRows(projection, query, filter, draft) {
  const terms = reviewSearchTerms(query);
  const rows = [];
  for (const [row, { change, searchText, hasComment }] of projection.search) {
    const view = projection.views.get(row);
    const categoryMatch = change.handled ? filter === 'handled' : filter === 'all' ||
      filter === 'revision' && isRevisionKind(change.kind) || filter === 'comment' && hasComment || filter === 'highlight' && change.kind === 'highlight';
    const visible = categoryMatch && matchesReviewTerms(searchText, terms);
    // Keep the active form mounted so its values and focus behavior survive filtering.
    const keepDraft = draft && (draftMatchesThread(draft, view) ||
      view?.companions?.some(({ view: entry }) => draftMatchesThread(draft, entry)));
    if (visible || keepDraft) rows.push({ row, change, visible });
  }
  return rows;
}

export function planNativeReviewResolution(editor, projection, rows, decision) {
  const { document, version, revisions, sources } = projection;
  if (editor.options.readOnly || editor.locked || editor.sourceMode ||
      editor.document !== document || document.version !== version) throw new Error('stale');

  const byBlock = new Map();
  for (const row of rows) {
    const token = revisions.get(row);
    if (!token) throw new Error('stale');
    const { blockId } = row[1];
    if (!byBlock.has(blockId)) byBlock.set(blockId, []);
    byBlock.get(blockId).push(resolveTokenEdit(token, decision, 'mark'));
  }
  return [...byBlock].reverse().flatMap(([blockId, edits]) => {
    const source = document.getBlock(blockId)?.text;
    if (source !== sources.get(blockId)) throw new Error('stale');
    return validateEdits(source, edits).map(edit => ({ ...edit, blockId }));
  });
}

export function reviewProjection(document, nativeRows, footnoteCommentsEnabled = true, enabled = true) {
  const blocks = enabled ? documentBlocks(document) : [];
  const index = blocks.length ? indexDocument({ documentSession: 1, revision: 1,
    blocks: normalizeBlocks(blocks, { allowMissingSource: true }) }, { footnoteCommentsEnabled }) : undefined;
  const footnotes = [];
  const footnoteSections = new Map();
  for (const item of index?.items ?? []) {
    const comment = item.comments[0];
    if (comment?.format !== 'footnote') continue;
    const { range, expectedText } = item.anchor;
    const row = [{ kind: 'highlight', text: item.anchorText, comment: comment.body, footnote: true, expectedText },
      { blockId: range.blockId, from: range.start, to: range.end }];
    footnotes.push(row);
    footnoteSections.set(row, item.section);
  }
  const blockOrder = new Map(blocks.map(({ id }, index) => [id, index]));
  const compare = ([, a], [, b]) => (blockOrder.get(a.blockId) ?? blocks.length) -
    (blockOrder.get(b.blockId) ?? blocks.length) || (a.blockId === b.blockId ? a.from - b.from : 0);
  const rows = footnotes.length ? [...nativeRows, ...footnotes].sort(compare) : nativeRows;
  const numbers = new Map();
  const attachedNumbers = new Map();
  let number = 0;
  let previous;
  for (const row of rows) {
    const [change, { blockId, from, to }] = row;
    const continuation = change.kind === 'comment' && previous?.blockId === blockId && previous.end === from;
    if (!continuation) numbers.set(row, ++number);
    const attached = attachedCommentStart(document, row);
    if (attached !== undefined && change.kind !== 'highlight') attachedNumbers.set(row, ++number);
    previous = !change.footnote && (change.kind === 'comment' || change.kind === 'highlight' || attached !== undefined)
      ? { blockId, end: to } : undefined;
  }
  const findRange = indexedReviewRanges(index);
  const sources = new Map(blocks.map(({ id, text }) => [id, text]));
  const itemsByStart = new Map();
  for (const item of index?.items ?? []) {
    if (!isRevisionKind(item.kind) || item.reviewWrapped) continue;
    const { blockId, start } = item.anchor.range;
    if (!itemsByStart.has(blockId)) itemsByStart.set(blockId, new Map());
    itemsByStart.get(blockId).set(start, item);
  }
  const revisions = new Map();
  const displayRows = new Map();
  for (const row of rows) {
    const [change, { blockId, from, to }] = row;
    const attached = attachedCommentStart(document, row);
    const primary = findRange(blockId, from, attached ?? to);
    if (primary?.handled) continue;
    const revision = itemsByStart.get(blockId)?.get(from);
    if (revision && revision.kind === change.kind && revision.anchor.range.end === (attached ?? to) &&
        (revision.oldText ?? revision.newText) === change.text &&
        (revision.kind !== 'substitution' || revision.newText === change.replacement)) {
      const [token] = tokensFromItems(sources.get(blockId), [revision]);
      revisions.set(row, token);
    }
    const comment = attached === undefined ? null : findRange(blockId, attached, to);
    const display = comment?.handled ? { ...change, comment: undefined } : change;
    displayRows.set(row, { change: display, section: primary?.section ?? comment?.section ?? footnoteSections.get(row) });
  }
  const views = commentViews(document, nativeRows.filter(row => displayRows.get(row)?.change === row[0]), numbers, attachedNumbers, index);
  const handledRows = handledReviewRows(document, index, numbers, views);
  const search = new Map();
  for (const [row, { change, section }] of displayRows) {
    if (!views.get(row)?.nested) search.set(row, nativeReviewSearchEntry(change, views.get(row), section));
  }
  for (const row of handledRows) search.set(row, nativeReviewSearchEntry(row[0], views.get(row), row[0].section));
  const revisionRows = [...displayRows.keys()].filter(([change]) => isRevisionKind(change.kind));
  return { document, version: document.version, revisionRows, revisions, sources, rows, handledRows, numbers, attachedNumbers, views, search };
}

// The beta4 renderer passes the same row tuples to this projection and to its
// original click handlers. Match only comments whose native slice is exact.
export function commentViews(document, rows, numbers, attachedNumbers, documentIndex) {
  const blocks = new Map();
  const ranges = new Map();
  for (const row of rows) {
    const [change, anchor] = row;
    const raw = change.kind === 'comment' ? change.text : change.comment;
    if (typeof raw !== 'string') continue;
    const { blockId, from, to } = anchor;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) continue;
    const markup = `{>>${raw}<<}`;
    const start = change.kind === 'comment' ? from : attachedCommentStart(document, row);
    if (start === undefined || start + markup.length !== to) continue;
    const block = document.getBlock(blockId);
    const source = block?.text;
    if (typeof source !== 'string' || source.slice(start, to) !== markup) continue;
    blocks.set(blockId, { blockId, source, kind: typeof block.type === 'string' ? block.type : 'paragraph' });
    if (!ranges.has(blockId)) ranges.set(blockId, new Map());
    const offsets = ranges.get(blockId);
    offsets.set(start, offsets.has(start) ? null : { end: to, row });
  }

  const result = new Map();
  if (!blocks.size) return result;
  const index = documentIndex ?? indexDocument({ documentSession: 1, revision: 1, blocks: [...blocks.values()] });
  const findRow = message => {
    const { blockId, start, end } = message.range;
    const native = ranges.get(blockId)?.get(start);
    return native?.end === end ? native.row : undefined;
  };
  for (const item of index.items) {
    if (item.threadInvalid) continue;
    for (const { first, replies } of item.threads) {
      const row = findRow(first);
      if (!row || first.metadataInvalid) continue;
      const replyRows = replies.map(findRow);
      const complete = replyRows.every(Boolean);
      const source = blocks.get(first.range.blockId).source;
      const replyTarget = complete && [first, ...replies].every(message =>
        message.format !== 'footnote' && !message.reviewWrapped && !message.metadataInvalid)
        ? { document, source, blockId: first.range.blockId, start: first.range.start, end: (replies.at(-1) ?? first).range.end }
        : null;
      const editTarget = !isReadOnlyCommentItem(item) && !first.reviewWrapped && first.type !== 'REPLY'
        ? { document, version: document.version, source, message: first, ...first.range } : null;
      result.set(row, { message: first, replies: complete ? replies : [], replyRows: complete ? replyRows : [], replyTarget, editTarget,
        numbers: [attachedNumbers?.get(row) ?? numbers?.get(row), ...replyRows.map(replyRow => numbers?.get(replyRow))] });
      if (complete) replies.forEach((message, position) => result.set(replyRows[position], { message, nested: true }));
    }
    for (const { indexes, highlight } of commentDisplayGroups(item)) {
      if (indexes.length < 2) continue;
      const rows = indexes.map(index => findRow(item.threads[index].first));
      const views = rows.map(row => result.get(row));
      if (!views.every(Boolean)) continue;
      const [head, ...companions] = views;
      head.companions = companions.map((view, index) => ({ view, row: rows[index + 1] }));
      head.highlight = highlight;
      for (const view of companions) view.nested = true;
    }
  }
  return result;
}

export function appendReviewReply(editor, target, input, settings, write, id, origin, replyCategory) {
  if (replyCategory !== undefined && !SELECTABLE_TYPE_TAGS.includes(replyCategory)) throw new Error('metadata');
  const { document, source, blockId, start, end } = target;
  if (editor.options.readOnly || editor.sourceMode || editor.document !== document || document.getBlock(blockId)?.text !== source) {
    throw new Error('stale');
  }
  const body = input.replace(/\r\n?/gu, '\n').trimStart();
  if (!body.trim()) throw new Error('empty');
  const author = settings.commentAuthor?.trim() || '审阅人';
  if (validateMeta({ author, type: 'REPLY' })) throw new Error('metadata');
  const blocks = normalizeBlocks(documentBlocks(document), { allowMissingSource: true });
  const index = blocks => indexDocument({ blocks, documentSession: 1, revision: 1 }).items;
  const items = index(blocks);
  const findThread = (entries, finish) => entries.filter(item => !item.threadInvalid).flatMap(item => item.threads)
    .find(({ first, replies }) => first.range.blockId === blockId && first.range.start === start &&
      (replies.at(-1) ?? first).range.end === finish);
  const thread = findThread(items, end);
  if (!thread || [thread.first, ...thread.replies].some(message =>
    message.format === 'footnote' || message.reviewWrapped || message.metadataInvalid)) throw new Error('invalid-thread');
  if (!thread.first.rcId) {
    const used = new Set(items.flatMap(item => item.comments.map(message => message.rcId)));
    if (id !== undefined && used.has(id)) throw new Error('stale');
    id ??= newThreadId(used);
  }
  let reference;
  if (origin !== undefined) {
    const messages = [thread.first, ...thread.replies];
    const targetIndex = messages.findIndex(message => message.range.start === origin);
    if (targetIndex < 0) throw new Error('stale');
    const availableIds = new Set(messages.map(message => message.messageId).filter(Boolean));
    const existing = messages[targetIndex].messageId;
    if (existing && messages.filter(message => message.messageId === existing).length !== 1) throw new Error('invalid-thread');
    reference = { targetIndex, targetId: existing ?? newMessageId(availableIds), messageId: newMessageId(availableIds), replyCategory };
  }
  const raw = source.slice(start, end);
  const block = blocks.find(block => block.blockId === blockId);
  const inTable = isTableBlock(block.kind);
  const markup = buildThreadMarkupWithReply(raw, author, body, {
    id, commentTime: settings.commentTime !== false, commentDateTimeFormat: settings.commentDateTimeFormat, reference, inTable,
  });
  if (!validateThreadAppend(raw, markup, body, reference, { inTable }).ok) throw new Error('syntax');
  const updated = { ...block, source: source.slice(0, start) + markup + source.slice(end) };
  const fresh = findThread(index(blocks.map(block => block.blockId === blockId ? updated : block)), start + markup.length);
  const appended = fresh?.replies.at(-1);
  if (fresh?.replies.length !== thread.replies.length + 1 || appended?.body !== body ||
      appended.messageId !== reference?.messageId || appended.replyTo !== reference?.targetId ||
      appended.replyCategory !== replyCategory) throw new Error('syntax');
  const range = { anchor: { blockId, offset: start }, focus: { blockId, offset: end } };
  if (!write(markup, range)) throw new Error('write-not-observed');
}

export function applyReviewCommentEdit(editor, target, input, type, write) {
  const { document, version, source, blockId, start, end, message } = target;
  const block = document.getBlock(blockId);
  if (editor.options.readOnly || editor.locked || editor.sourceMode || editor.document !== document ||
      document.version !== version || block?.text !== source) throw new Error('stale');
  const body = input.replace(/\r\n?/gu, '\n');
  if (!body.trim()) throw new Error('empty');
  const raw = source.slice(start, end);
  const markup = rewriteIndexedComment(raw, message, type, body, { inTable: isTableBlock(block.type) });
  if (markup === null) throw new Error('syntax');
  if (markup === raw) return;

  const updated = source.slice(0, start) + markup + source.slice(end);
  const blocks = normalizeBlocks(documentBlocks(document).map(entry => entry.id === blockId
    ? { ...entry, text: updated } : entry), { allowMissingSource: true });
  const index = indexDocument({ blocks, documentSession: 1, revision: 1 });
  const item = index.items.find(entry => entry.threads.some(({ first }) =>
    first.range.blockId === blockId && first.range.start === start));
  const edited = item?.threads.find(({ first }) => first.range.blockId === blockId && first.range.start === start)?.first;
  const expectedBody = message.rcId && body !== message.body ? body.replace(/^[^\S\r\n]+/u, '') : body;
  if (!edited || isReadOnlyCommentItem(item) || edited.range.end !== start + markup.length ||
      edited.format !== message.format || edited.reviewWrapped || (edited.type ?? '') !== type || edited.body !== expectedBody ||
      edited.rcId !== message.rcId || edited.messageId !== message.messageId || edited.replyTo !== message.replyTo) {
    throw new Error('syntax');
  }
  const range = { anchor: { blockId, offset: start }, focus: { blockId, offset: end } };
  if (!write(markup, range)) throw new Error('write-not-observed');
}

function draftMatchesThread(draft, view) {
  const target = draft?.editing ? view?.editTarget : view?.replyTarget;
  return target && draft?.target.document === target.document && draft.target.blockId === target.blockId &&
    draft.target.start === target.start;
}

export function renderReplyTrigger(jsx, translate, editor, view, message, draft, setDraft, editing = false) {
  const target = editing ? view?.editTarget : view?.replyTarget;
  if (!target || editor.options.readOnly || editor.locked || editor.sourceMode || message.reviewWrapped ||
      (editing && message !== view.message)) return null;
  const chinese = translate('Review') === '审阅';
  const label = editing ? (chinese ? '编辑批注' : 'Edit comment') : (chinese ? '回复' : 'Reply');
  const origin = message.range.start;
  const expanded = Boolean(draftMatchesThread(draft, view) && draft.origin === origin && !!draft.editing === editing);
  return jsx.jsx('button', { type: 'button',
    className: `wb-attachments-row-action ${editing ? 'cm-native-edit-trigger' : 'cm-native-reply-trigger'}`,
    'aria-label': label, 'data-tooltip': label, 'aria-expanded': expanded,
    onMouseDown: event => event.preventDefault(),
    onClick: event => {
      event.stopPropagation();
      setDraft(expanded ? null : { target, origin, editing, trigger: event.currentTarget });
    },
    children: reviewIcon(jsx, editing ? 'edit' : 'reply', editing
      ? 'M16 3a2.8 2.8 0 0 1 4 4L8 19l-5 2 2-5Zm-2 2 4 4'
      : 'm9 9-5 5 5 5M20 5v4a5 5 0 0 1-5 5H4'),
  });
}

export function createReviewComment(jsx, react) {
  return function NativeReviewComment({ editor, translate, view, write, settings, renderReplyActions, locateReply, draft, setDraft, timeFormats }) {
    const [error, setError] = react.useState(null);
    const chinese = translate('Review') === '审阅';
    const active = !editor.options.readOnly && !editor.locked && !editor.sourceMode && draftMatchesThread(draft, view);
    function close() {
      setDraft(null);
      draft.trigger?.focus();
    }
    function submit(event) {
      event.preventDefault();
      try {
        const fields = event.currentTarget.elements;
        if (draft.editing) applyReviewCommentEdit(editor, draft.target, fields.reply.value, fields.commentType.value, write);
        else appendReviewReply(editor, draft.target, fields.reply.value, settings(), write, undefined, draft.origin, fields.commentType.value);
        close();
      } catch (failure) { setError({ draft, code: failure.message }); }
    }
    const errorCode = error?.draft === draft ? error?.code : null;
    const editing = active && draft.editing;
    const original = editing ? draft.target.message : null;
    const defaults = active && !editing ? settings() : {};
    const author = editing ? original.author?.trim() || (chinese ? '未知作者' : 'Unknown author')
      : defaults.commentAuthor?.trim() || '审阅人';
    const initial = Array.from(author)[0];
    const configuredType = defaults.commentType?.trim().toUpperCase();
    const defaultType = editing ? original.type ?? '' : SELECTABLE_TYPE_TAGS.includes(configuredType) ? configuredType : 'NOTE';
    const types = SELECTABLE_TYPE_TAGS.includes(defaultType) ? SELECTABLE_TYPE_TAGS : [defaultType, ...SELECTABLE_TYPE_TAGS];
    const cancel = editing ? (chinese ? '取消编辑' : 'Cancel edit') : (chinese ? '取消回复' : 'Cancel reply');
    const send = editing ? (chinese ? '保存批注' : 'Save comment') : (chinese ? '发送回复' : 'Send reply');
    const replyForm = message => active && draft.origin === message.range.start ? jsx.jsxs('form', {
      className: 'cm-native-review-input cm-native-inline-reply', onSubmit: submit,
      onClick: event => event.stopPropagation(),
      onKeyDown: event => {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter' && event.ctrlKey && !event.repeat) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }, children: [
        jsx.jsxs('div', { className: 'cm-native-reply-form-header', children: [
          jsx.jsx('span', { className: 'cm-native-reply-avatar', 'aria-hidden': true, children: initial }),
          jsx.jsx('strong', { className: 'cm-native-reply-author', title: author, children: author }),
          reviewTypeSelect(jsx, chinese, editing ? (chinese ? '批注类型' : 'Comment type') : (chinese ? '回复类型' : 'Reply type'), defaultType, types),
          jsx.jsx('button', { type: 'button', onClick: close, title: cancel, 'aria-label': cancel,
            children: reviewIcon(jsx, 'cancel', 'm6 6 12 12M18 6 6 18') }),
        ] }),
        jsx.jsxs('div', { className: 'cm-native-reply-form-body', children: [
          jsx.jsx('textarea', { name: 'reply', rows: editing ? 2 : 1, required: true, autoFocus: true,
            defaultValue: original?.body, 'aria-label': editing ? (chinese ? '批注内容' : 'Comment text') : (chinese ? '回复内容' : 'Reply text'),
            placeholder: editing ? undefined : (chinese ? '输入回复' : 'Write a reply') }),
          jsx.jsx('button', { type: 'submit', title: send, 'aria-label': send,
            children: reviewIcon(jsx, editing ? 'save' : 'send', editing ? 'm5 12 4 4L19 6' : 'm3 4 18 8-18 8 4-8zm4 8h14') }),
        ] }),
        errorCode ? jsx.jsx('span', { className: 'cm-native-review-feedback', role: 'status',
          children: chinese ? (editMessages[errorCode] ?? editMessages.failed) :
            editing ? 'Could not save the comment. Check the comment and try again.' : 'Could not send the reply. Check the comment and try again.' }) : null,
      ],
    }, editing ? 'edit' : 'reply') : null;
    return renderComment(jsx, translate, view, renderReplyActions, replyForm, locateReply, timeFormats);
  };
}

function replyLocationProps(translate, row, locateReply) {
  if (!locateReply || !row) return {};
  return {
    ...reviewLocateHandlers(() => locateReply(row)),
    'aria-label': translate('Review') === '审阅' ? '定位批注' : 'Locate comment',
  };
}

export function renderCommentGroup(jsx, translate, view, renderMessage, renderActions, locateReply) {
  const first = renderMessage(view);
  if (!view.companions?.length) return first;
  const chinese = translate('Review') === '审阅';
  const others = view.companions.map(({ view: entry, row }) => jsx.jsxs('li', {
    ...replyLocationProps(translate, row, locateReply),
    children: [renderMessage(entry), renderActions(row, entry, entry.message)],
  }, entry.message.range.start));
  if (view.highlight) {
    const label = chinese ? '对高亮的批注' : 'Comments on the highlight';
    return jsx.jsxs('details', {
      className: 'cm-native-comment-replies', open: true, onClick: event => event.stopPropagation(),
      children: [jsx.jsx('summary', { children: chinese ? `${others.length + 1} 条${label}` : `${label} (${others.length + 1})` }),
        jsx.jsxs('ul', { className: 'cm-native-comment-reply-list', 'aria-label': label,
          children: [jsx.jsx('li', { children: first }, view.message.range.start), ...others] })],
    });
  }
  return jsx.jsxs('div', { className: 'cm-native-comment-thread', children: [first, jsx.jsxs('details', {
    className: 'cm-native-comment-replies', open: true, onClick: event => event.stopPropagation(),
    children: [jsx.jsx('summary', { children: chinese ? `${others.length} 条对首条批注的回复` : `Replies to the first comment (${others.length})` }),
      jsx.jsx('ol', { className: 'cm-native-comment-reply-list', children: others })],
  })] });
}

export function renderComment(jsx, translate, view, renderReplyActions, replyForm, locateReply, timeFormats = commentTimeFormats()) {
  const now = new Date();
  const node = jsx.jsx;
  const nodes = jsx.jsxs;
  const chinese = translate('Review') === '审阅';
  const { message, replies, numbers } = view;
  const messages = [message, ...replies];
  const byId = new Map();
  messages.forEach((entry, index) => {
    if (entry.messageId) byId.set(entry.messageId, byId.has(entry.messageId) ? null : { entry, index });
  });
  const positions = [];
  for (const [index, entry] of messages.entries()) {
    const linked = entry.replyTo ? byId.get(entry.replyTo) : null;
    const target = linked && linked.index < index ? linked : null;
    const depth = target?.index > 0 ? Math.min(3, positions[target.index].depth + 1) : 0;
    positions.push({ target, depth, children: [] });
    if (index > 0) positions[target?.index ?? 0].children.push(index);
  }
  // Walk each branch together for display, keeping source indexes for links and actions.
  const orderedReplies = [];
  const pending = [...positions[0].children].reverse();
  while (pending.length) {
    const index = pending.pop();
    orderedReplies.push(index);
    const { children } = positions[index];
    for (let child = children.length - 1; child >= 0; child -= 1) pending.push(children[child]);
  }
  function renderMessage(message, index) {
    const metadata = [];
    if (message.author) metadata.push(node('strong', { children: message.author }, 'author'));
    if (message.date?.trim()) {
      metadata.push(node('time', { title: message.date.trim(), children: formatCommentTime(message.date, timeFormats, now) }, 'date'));
    }
    const badge = message.type === 'REPLY' ? message.replyCategory : message.type;
    if (badge) metadata.push(node('span', { className: 'cm-native-comment-type', 'data-type': badge, children: badge }, 'type'));
    const { target } = positions[index];
    const targetLabel = target && [numbers?.[target.index] ? `#${numbers[target.index]}` :
      target.index === 0 ? (chinese ? '原批注' : 'original comment') : (chinese ? `第 ${target.index} 条回复` : `reply ${target.index}`),
    target.entry.author].filter(Boolean).join(' · ');
    const reference = target ? node('button', {
      type: 'button', className: 'cm-native-reply-reference', title: target.entry.body,
      children: `${chinese ? '回复' : 'Reply to'} ${targetLabel || (chinese ? '原消息' : 'message')}`,
      onClick: event => {
        event.stopPropagation();
        const thread = event.currentTarget.closest('.cm-native-comment-thread');
        const destination = thread?.querySelector(`[data-cm-message-index="${target.index}"]`);
        destination?.scrollIntoView({ block: 'nearest' });
        destination?.focus({ preventScroll: true });
      },
    }) : message.replyTo ? node('span', { className: 'cm-native-reply-reference-missing',
      children: chinese ? '原回复对象不可用' : 'Original message unavailable' }) : null;
    return nodes('span', {
      className: 'cm-native-comment-message',
      children: [metadata.length ? node('span', { className: 'cm-native-comment-meta', children: metadata }) : null,
        reference,
        node(message.reviewWrapped ? 's' : 'span', { className: 'cm-native-comment-body',
          'data-cm-message-index': index, tabIndex: -1, children: message.body })],
    });
  }
  return nodes('div', {
    className: 'cm-native-comment-thread',
    children: [renderMessage(message, 0), replyForm?.(message), replies.length ? nodes('details', {
      className: 'cm-native-comment-replies', open: true,
      onClick: event => event.stopPropagation(),
      children: [node('summary', { children: chinese ? `${replies.length} 条回复` : `Replies (${replies.length})` }),
        node('ol', { className: 'cm-native-comment-reply-list', children: orderedReplies.map(index => {
           const reply = messages[index];
          return nodes('li', { 'data-reply-depth': positions[index].depth,
            ...replyLocationProps(translate, view.replyRows[index - 1], locateReply),
            children: [renderMessage(reply, index), renderReplyActions?.(view.replyRows[index - 1], reply), replyForm?.(reply)],
          }, reply.range.start);
         }) })],
    }) : null],
  });
}
