// Shared index -> resolution-token conversion.
//
// Both the page (Accepted View / Clean Text) and the Worker (bulk accept) need
// the same mapping from ReviewIndex items to flat source tokens. Keeping one
// implementation here prevents the two from drifting apart.

/**
 * Comment formats that are read-only: named attributes and footnote comments
 * must keep their source structure, so they never become write/clean tokens
 * (contracts/review-markup, B02).
 */
const READ_ONLY_FORMATS = new Set(['named-attributes', 'footnote']);

function isReadOnlyComment(comment) {
  return comment?.metadataInvalid === true || READ_ONLY_FORMATS.has(comment?.format);
}

export function isReadOnlyCommentItem(item) {
  return item.kind === 'comment' && (item.threadInvalid === true || item.comments.some(isReadOnlyComment));
}

/**
 * Convert index items for one source block into resolution tokens.
 * `source` must be the block source the items were indexed from.
 *
 * Include handled ranges so cleaning and accepting consume both `~~` delimiters.
 */
export function tokensFromItems(source, items) {
  const tokens = [];
  for (const item of items) {
    const r = item.anchor.range;
    const raw = source.slice(r.start, r.end);
    const shell = item.outerRange ? { reviewWrapped: true, handled: true,
      outerFrom: item.outerRange.start, outerTo: item.outerRange.end } : {};
    if (item.kind === 'addition') {
      tokens.push({ type: 'addition', from: r.start, to: r.end, raw, text: item.newText, ...shell });
    } else if (item.kind === 'deletion') {
      tokens.push({ type: 'deletion', from: r.start, to: r.end, raw, oldText: item.oldText, ...shell });
    } else if (item.kind === 'substitution') {
      tokens.push({ type: 'substitution', from: r.start, to: r.end, raw,
        oldText: item.oldText, newText: item.newText });
    } else if (item.kind === 'highlight') {
      tokens.push({ type: 'highlight', from: r.start, to: r.end, raw, text: item.anchorText, ...shell });
    } else if (item.kind === 'comment') {
      // Read-only comments (named attributes, footnote) keep their source
      // structure and must not appear as writable/cleanable tokens.
      if (isReadOnlyCommentItem(item)) continue;
      const first = item.comments[0];
      const last = item.comments.at(-1);
      const from = item.anchorIsHighlight ? r.start : first.outerRange?.start ?? r.start;
      const to = last.outerRange?.end ?? last.range.end;
      tokens.push({
        type: 'comment', from, to, raw: source.slice(from, to), anchorText: item.anchorText ?? '',
        anchorRange: item.anchorIsHighlight ? r : undefined,
        threads: item.threads, reviewWrapped: item.reviewWrapped === true,
      });
    }
  }
  return tokens.sort((a, b) => a.from - b.from);
}

/** Group index items by their block id for per-block token conversion. */
export function itemsByBlock(index) {
  const byBlock = new Map();
  for (const item of index.items) {
    const id = item.anchor.range.blockId;
    if (!byBlock.has(id)) byBlock.set(id, []);
    byBlock.get(id).push(item);
  }
  return byBlock;
}
