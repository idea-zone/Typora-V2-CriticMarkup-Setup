import { inlineExclusions, isEscaped, isTableBlock, scanRanges, selectBlocks } from './markdown.js';
import { indexDocument } from './review-index.js';
import { normalizeBlocks } from './snapshot.js';
import { buildAnchoredCommentMarkup, buildStandaloneCommentMarkup, newThreadId, validateMeta } from './thread.js';

export const editMessages = {
  select: '请先在正文中选中文字。',
  caret: '请先把光标放在正文中。',
  cross: '请在同一段落或同一表格单元格内选择文字。',
  excluded: '选区位于代码、链接目标或其他不可标记区域。',
  nested: '选区与已有审阅标记重叠，请调整选区。',
  syntax: '这段文字含有冲突的分隔符，无法完整写入标记。',
  metadata: '请检查设置中的评论人和评论类型，避免空值、分隔符或换行。',
  'id-unavailable': '无法生成可用的评论标识，请重试。',
  empty: '请输入内容。',
  orphan: '移除这条评论会留下无主回复，请先处理其回复。',
  'already-handled': '此标记已处理。',
  unchanged: '没有需要保存的修改。',
  'read-only': 'Typora 未授予当前文档编辑权。',
  unsupported: '当前 Typora 未提供这项操作所需的能力。',
  'invalid-thread': '该评论线程结构无效（ID 重复或跨段落），已停止写回。',
  stale: '正文或选区已变化，请重新选择。',
  window: '无法唯一确认正文窗口，请重新打开侧栏后重试。',
  failed: '写入未获确认。请核对正文后再操作。',
  'write-not-observed': 'Typora 未应用本次修改，目标块仍是原文。',
  'write-unverified': '无法确认写入结果。请核对正文后再操作。',
  busy: '上一项操作尚未结束。',
  done: '已写入正文。',
  cancel: '',
};

export class EditError extends Error {}
const fail = code => { throw new EditError(code); };
const wrappers = { addition: '++', deletion: '--', highlight: '==' };
export const actions = [...Object.keys(wrappers), 'substitution', 'comment'];

function indexed(block) {
  return indexDocument({ blocks: [block], revision: 1, documentSession: 1 });
}

export function captureSelection(raw, selection, action) {
  const { anchor, focus } = selection ?? {};
  if (!anchor || !focus) fail(action === 'comment' ? 'caret' : 'select');
  if (anchor.blockId !== focus.blockId) fail('cross');
  const blocks = normalizeBlocks(raw, { allowMissingSource: true });
  const block = selectBlocks(blocks).find(b => b.blockId === anchor.blockId);
  if (!block || block.missingSource) fail('excluded');
  const { source } = block;
  const start = Math.min(anchor.offset, focus.offset);
  const end = Math.max(anchor.offset, focus.offset);
  if (![anchor.offset, focus.offset].every(Number.isSafeInteger) || start < 0 || end > source.length) fail('stale');
  if (start === end && action !== 'comment') fail('select');
  const text = source.slice(start, end);
  if (selection.markdown !== text) fail('stale');
  if (/[\r\n]/u.test(text)) fail('cross');
  const emptyParagraph = !source && block.kind === 'paragraph';
  const segment = scanRanges(block).find(([a, b]) => a <= start && end <= b);
  if (!segment && !emptyParagraph) fail('excluded');
  const overlaps = (a, b) => start < b && end > a;
  if (segment && inlineExclusions(source, ...segment).some(([a, b]) => overlaps(a, b))) fail('excluded');
  const { items, diagnostics } = indexed(block);
  const occupied = items.flatMap(item => [item.anchor.range, ...item.comments.map(c => c.range)]);
  if ([...occupied, ...diagnostics.map(d => d.range).filter(Boolean)].some(r => overlaps(r.start, r.end))) fail('nested');
  let usedThreadIds;
  if (action === 'comment' && start === end) {
    const { items } = indexDocument({ blocks, revision: 1, documentSession: 1 });
    usedThreadIds = new Set(items.flatMap(item => item.comments.map(comment => comment.rcId)).filter(Boolean));
  }
  return { block, start, end, text, usedThreadIds, range: { anchor: { blockId: block.blockId, offset: start },
    focus: { blockId: block.blockId, offset: end } } };
}

export function makeEdit(target, action, input, settings = {}, now = new Date(), id) {
  const { text, block, start, end } = target;
  const inTable = isTableBlock(block.kind);
  let markup;
  if (Object.hasOwn(wrappers, action)) {
    const delimiter = wrappers[action];
    markup = '{' + delimiter + text + delimiter + '}';
  } else {
    if (action !== 'comment' && !input?.trim()) fail('empty');
    if (action === 'comment' && input?.trim() === '' && !text) {
      // Anchorless comment with no body and no selection has nothing to attach.
      fail('empty');
    }
    if (action === 'substitution') {
      if (/[\r\n]/u.test(input)) fail('cross');
      if (inTable && [...input.matchAll(/\|/gu)].some(m => !isEscaped(input, m.index))) fail('syntax');
      markup = '{~~' + text + '~>' + input + '~~}';
    } else if (action === 'comment') {
      const author = (settings.commentAuthor ?? '审阅人').trim();
      const type = (settings.commentType ?? 'NOTE').trim();
      if (validateMeta({ author, type })) fail('metadata');
      const commentTime = settings.commentTime !== false;
      const commentDateTimeFormat = settings.commentDateTimeFormat;
      if (text) {
        // Selection-anchored comment: NO rc-ID until the first reply (ADR-007).
        markup = buildAnchoredCommentMarkup(text, author, type, input, { now, commentTime, commentDateTimeFormat, inTable });
      } else {
        // Anchorless comment is created WITH an rc-ID immediately (ADR-007).
        let threadId;
        try { threadId = id === undefined ? newThreadId(target.usedThreadIds) : 'rc-' + id; }
        catch { fail('id-unavailable'); }
        markup = buildStandaloneCommentMarkup(author, type, { id: threadId, now, commentTime, commentDateTimeFormat, body: input, inTable });
      }
    } else fail('syntax');
  }
  // Validate in context: escaped openings, nested delimiters and table boundaries
  // can change the meaning even when the standalone fragment looks valid.
  const after = block.source.slice(0, start) + markup + block.source.slice(end);
  const { items, diagnostics } = indexed({ ...block, source: after });
  const finish = start + markup.length;
  if (diagnostics.some(d => d.range && d.range.start < finish && d.range.end > start)) fail('syntax');
  const ranges = items.flatMap(i => [i.anchor.range, ...i.comments.map(c => c.range)]);
  const starts = items.flatMap(i => [i.anchor.range.start, ...i.comments.map(c => c.range.start)]);
  const ends = items.flatMap(i => [i.anchor.range.end, ...i.comments.map(c => c.range.end)]);
  // An anchored comment merges into one item whose anchor covers only `{==..==}`;
  // the inserted markup ends at the last comment block, so accept either endpoint.
  if (!starts.includes(start) || !ends.includes(finish)) fail('syntax');
  if (action === 'comment') {
    const expectedBody = input.replace(/\r\n?/gu, '\n').trimStart();
    const added = items.flatMap(i => i.comments).find(c => c.body === expectedBody);
    if (!added) fail('syntax');
  } else {
    const item = items.find(i => i.anchor.range.start === start && i.anchor.range.end === finish);
    if (!item || (action === 'substitution' && (item.oldText !== text || item.newText !== input))) fail('syntax');
  }
  return { markup, after };
}
