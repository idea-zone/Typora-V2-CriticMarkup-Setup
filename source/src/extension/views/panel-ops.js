// Pure UI operation catalog for one review item. Kept separate from panel.js
// so it can be unit-tested without a browser/Typora window.

import { isReadOnlyCommentItem, tokensFromItems } from './tokens.js';
import { isRevisionKind } from './resolution.js';
/** Build the source token used by a card action, including any handled wrapper. */
export function itemToken(item, source) {
  return tokensFromItems(source, [item])[0] ?? null;
}

/**
 * Operation-button catalog for one review item.
 */
function uniqueBlockText(blocks, blockId) {
  const matches = blocks.filter(block => (block.id ?? block.blockId) === blockId);
  if (matches.length !== 1) return null;
  return typeof matches[0].text === 'string' ? matches[0].text : matches[0].source;
}

function rawCommentItem(item, source) {
  const first = item.comments[0];
  const last = item.comments.at(-1);
  if (!first || !last) return '';
  return source.slice(item.outerRange?.start ?? first.outerRange?.start ?? item.anchor.range.start,
    last.outerRange?.end ?? last.range.end);
}

export function rebindCommentDraft(item, originalBlocks, index, blocks) {
  if (!index || !blocks || item.anchor.documentSession !== index.documentSession) return null;
  if (index.items.includes(item)) return item;
  const { blockId } = item.anchor.range;
  const original = uniqueBlockText(originalBlocks, blockId);
  const current = uniqueBlockText(blocks, blockId);
  if (typeof original !== 'string' || typeof current !== 'string') return null;
  const raw = rawCommentItem(item, original);
  if (!raw) return null;
  const rcId = item.comments[0]?.rcId;
  if (!rcId && (original.indexOf(raw) !== original.lastIndexOf(raw) ||
      current.indexOf(raw) !== current.lastIndexOf(raw))) return null;
  const candidates = index.items.filter(candidate => {
    if (candidate.kind !== 'comment' || candidate.anchor.range.blockId !== blockId || isReadOnlyCommentItem(candidate)) return false;
    if (rcId ? candidate.entryKey !== item.entryKey : candidate.section !== item.section) return false;
    return rawCommentItem(candidate, current) === raw;
  });
  if (candidates.length !== 1) return null;
  return candidates[0];
}

export function itemOps(item) {
  if (!item || !item.kind) return [];
  if (item.kind === 'comment') {
    if (isReadOnlyCommentItem(item)) return [];
    const remove = { id: 'comment-delete', label: '删除', aria: '删除第 ' + item.viewNumber + ' 项评论' };
    if (item.reviewWrapped) return [remove];
    return [
      remove,
      { id: 'comment-edit', label: '编辑', aria: '编辑第 ' + item.viewNumber + ' 项评论' },
      { id: 'comment-reply', label: '回复', aria: '回复第 ' + item.viewNumber + ' 项评论' },
    ];
  }
  if (!item.reviewWrapped && item.kind === 'highlight') {
    return [
      { id: 'highlight-resolve', label: '解决高亮', aria: `解决第 ${item.viewNumber} 项高亮` },
      { id: 'highlight-delete', label: '取消高亮', aria: `取消第 ${item.viewNumber} 项高亮` },
    ];
  }
  if (!item.reviewWrapped && isRevisionKind(item.kind)) {
    return [
      { id: 'change-accept', label: '接受', aria: '接受第 ' + item.viewNumber + ' 项修订' },
      { id: 'change-reject', label: '拒绝', aria: '拒绝第 ' + item.viewNumber + ' 项修订' },
    ];
  }
  return [];
}

/**
 * Whether Copy Clean Text may report success. An empty projection carries no
 * text, so claiming "copied" would be a false success (B08). Returns the status
 * message to show, or null when copying is appropriate.
 */
export function copyGuard(cleanText) {
  if (typeof cleanText !== 'string') return '没有可复制的正文内容（预览为空）。';
  if (cleanText.trim() === '') return '没有可复制的正文内容（预览为空）。';
  return null;
}

/**
 * Confirmation text for "accept all". Kept pure so the exact scope and the
 * non-destructive guarantee can be asserted without a browser. Returns null
 * when there is nothing to accept (button should stay disabled).
 */
export function acceptAllPrompt(stats = {}, decision = 'accept') {
  const action = decision === 'reject' ? '拒绝' : '接受';
  const changes = Number(stats.changes || 0);
  if (changes === 0) return null;
  return {
    title: `确认全部${action}？`,
    message: `将按当前设置${action} ${changes} 处待审阅修订（新增、删除、替换）。高亮和批注会保留。` +
      '操作前保存全文快照，完成后校验全文。在当前 Typora 构建中，请在源码模式执行以保留批量撤销和重做。',
    cancelLabel: '取消',
    confirmLabel: `确认全部${action}`,
  };
}

/**
 * Map a command id to the panel-side action the page should perform. This is
 * the single bridge from menu/F1 commands to the same handlers the buttons use,
 * so commands never diverge from the panel. Returns null for unknown ids.
 *
 * Shape: { kind: 'tool', action } | { kind: 'cursor', op } | { kind: 'view', action }
 */
export function commandPanelAction(commandId) {
  switch (commandId) {
    case 'mark-addition': return { kind: 'tool', action: 'addition' };
    case 'mark-deletion': return { kind: 'tool', action: 'deletion' };
    case 'mark-highlight': return { kind: 'tool', action: 'highlight' };
    case 'mark-substitution': return { kind: 'tool', action: 'substitution' };
    case 'comment-selection': return { kind: 'tool', action: 'comment' };
    case 'strip-at-cursor': return { kind: 'cursor', op: 'strip' };
    case 'accept-change-at-cursor': return { kind: 'cursor', op: 'accept' };
    case 'reject-change-at-cursor': return { kind: 'cursor', op: 'reject' };
    case 'accept-all-changes': return { kind: 'view', action: 'accept-all' };
    case 'copy-clean-text': return { kind: 'view', action: 'copy-clean' };
    case 'refresh-review-panel': return { kind: 'view', action: 'refresh-review-panel' };
    default: return null;
  }
}


