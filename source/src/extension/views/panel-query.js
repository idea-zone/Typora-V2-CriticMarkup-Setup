import { isRevisionKind } from './resolution.js';

export const commentTypeLabels = { ASK: '提问', EDIT: '修改建议', PRAISE: '赞赏', NOTE: '备注' };

const kindAliases = {
  addition: ['插入', '新增', '添加', 'insertion', 'inserted', 'add'],
  deletion: ['删除', 'deleted', 'remove'],
  substitution: ['替换', 'replacement', 'replaced'],
  highlight: ['高亮', 'highlights', 'highlighted'],
  comment: ['评论', '批注', 'comments', 'note'],
};

function isHighlightComment(item) {
  return item.kind === 'comment' && item.anchorText !== undefined;
}

function isHandledThread({ first, replies }) {
  return first.reviewWrapped === true && replies.every(message => message.reviewWrapped === true);
}

export function projectApprovalCards(items, filter) {
  const handled = filter === 'handled';
  const cards = [];
  let attachedItem;
  for (const [offset, item] of items.entries()) {
    const threads = item.threads.flatMap((thread, index) =>
      isHandledThread(thread) === handled && (item !== attachedItem || index !== 0) ? [index] : []);
    if (item.kind === 'comment' ? !threads.length : !!item.reviewWrapped !== handled) continue;
    const card = { item, threads };
    const next = items[offset + 1];
    if (!handled && isRevisionKind(item.kind) && next?.kind === 'comment' && !isHighlightComment(next)) {
      const first = next.threads[0];
      const mark = item.anchor.range;
      if (first && !isHandledThread(first) && first.first.range.blockId === mark.blockId && first.first.range.start === mark.end) {
        card.attached = { item: next, threadIndex: 0 };
        attachedItem = next;
      }
    }
    cards.push(card);
  }
  return cards;
}

export function matchesApprovalFilter({ item, attached }, filter) {
  if (filter === 'revision') return isRevisionKind(item.kind);
  if (filter === 'comment') return item.kind === 'comment' || Boolean(attached);
  if (filter === 'highlight') return item.kind === 'highlight' || isHighlightComment(item);
  return filter === 'all' || filter === 'handled';
}

export function reviewSearchTerms(query) {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

export function reviewSearchText(fields) {
  return fields.filter(value => typeof value === 'string').join('\n').toLowerCase();
}

export function matchesReviewTerms(text, terms) {
  return terms.every(term => text.includes(term));
}

export function matchesReviewSearch({ item, threads, attached }, terms, scope) {
  if (!terms.length) return true;
  const fields = [item.section, item.anchorText, item.oldText, item.newText, item.kind, ...kindAliases[item.kind]];
  if (isRevisionKind(item.kind)) fields.push('修订', 'revision', 'revisions');
  if (isHighlightComment(item)) fields.push('highlight', ...kindAliases.highlight);
  if (scope === 'handled') fields.push('已处理', 'handled');
  function addThread({ first, replies }) {
    for (const { body, author, type, replyCategory } of [first, ...replies]) {
      fields.push(body, author, type, replyCategory, commentTypeLabels[type], commentTypeLabels[replyCategory]);
      if (type === 'REPLY') fields.push('回复');
    }
  }
  for (const index of threads) addThread(item.threads[index]);
  if (attached) {
    fields.push('comment', ...kindAliases.comment);
    addThread(attached.item.threads[attached.threadIndex]);
  }
  return matchesReviewTerms(reviewSearchText(fields), terms);
}
