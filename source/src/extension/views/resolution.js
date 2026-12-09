// Pure resolution transforms: accept/reject matrix, Strip, Clean Text and
// Accepted View projection. No host, DOM, storage or clipboard access.
//
import { splitThreadRaw } from './thread.js';
import { isEscaped, selectBlocks } from './markdown.js';
import { itemsByBlock, tokensFromItems } from './tokens.js';

const STRIKE = '~~';

export class ResolutionError extends Error {}

export const isRevisionKind = kind => kind === 'addition' || kind === 'deletion' || kind === 'substitution';

function strike(text) {
  return text ? `${STRIKE}${text}${STRIKE}` : '';
}

function handledSubstitutionPart(text, delimiter) {
  const closer = `${delimiter}}`;
  for (let at = text.indexOf(closer); at >= 0; at = text.indexOf(closer, at + 1)) {
    if (!isEscaped(text, at)) throw new ResolutionError('discarded substitution contains a conflicting delimiter');
  }
  return strike(`{${delimiter}${text}${closer}`);
}

function unchanged(token) {
  return { from: token.from, to: token.to, text: token.raw, expected: token.raw };
}

/**
 * Compute the source edit for one single-line token.
 * `token` shape: { type, from, to, raw, reviewWrapped?, outerFrom?, outerTo?,
 *                  text?, oldText?, newText?, handled? }
 */
export function resolveTokenEdit(token, decision, mode = 'modify', threadIndex) {
  if (token.type === 'comment') {
    const action = decision === 'accept' || decision === 'reject' ? 'resolve' : decision;
    if (!['resolve', 'delete'].includes(action)) throw new ResolutionError('unsupported comment action');
    return resolveComment(token, action, mode, threadIndex);
  }
  if (token.handled || token.reviewWrapped) return unchanged(token);
  if (token.type === 'highlight' && decision === 'delete') return stripToken(token);
  if (!['accept', 'reject'].includes(decision)) throw new ResolutionError('unsupported review action');
  const mark = mode === 'mark';
  const accept = decision === 'accept';
  let text;
  switch (token.type) {
    case 'addition': text = accept ? token.text : mark ? strike(token.raw) : ''; break;
    case 'highlight': text = token.text; break;
    case 'deletion': text = accept ? mark ? strike(token.raw) : '' : token.oldText ?? token.text; break;
    case 'substitution':
      if (accept) text = (mark ? handledSubstitutionPart(token.oldText, '--') : '') + token.newText;
      else text = token.oldText + (mark ? handledSubstitutionPart(token.newText, '++') : '');
      break;
    default: throw new ResolutionError(`unsupported token type: ${token.type}`);
  }
  return { ...unchanged(token), text };
}

function resolveComment(token, action, mode, threadIndex) {
  const threads = token.threads ?? [];
  if (threadIndex !== undefined && !threads[threadIndex]) throw new ResolutionError('unknown comment thread');
  const edits = [];
  let pending = false;
  const slice = (from, to) => token.raw.slice(from - token.from, to - token.from);
  const replace = (from, to, text) => edits.push({ from: from - token.from, to: to - token.from,
    text, expected: slice(from, to) });
  const deletedShells = new Set();
  for (const [index, thread] of threads.entries()) {
    const messages = [thread.first, ...thread.replies];
    if (threadIndex !== undefined && threadIndex !== index) {
      pending ||= messages.some(message => !message.reviewWrapped);
      continue;
    }
    if (action === 'resolve' && mode === 'mark') {
      let run;
      for (const message of [...messages, null]) {
        if (message && !message.reviewWrapped) {
          run = { from: run?.from ?? message.range.start, to: message.range.end };
        } else if (run) {
          replace(run.from, run.to, strike(slice(run.from, run.to)));
          run = undefined;
        }
      }
    } else {
      for (const message of messages) {
        if (action === 'resolve' && message.reviewWrapped) continue;
        replace(message.range.start, message.range.end, '');
      }
      if (action === 'delete') {
        for (const { outerRange: shell } of messages) {
          if (!shell || deletedShells.has(shell)) continue;
          const otherUsesShell = threadIndex !== undefined && threads.some((other, i) => i !== index &&
            [other.first, ...other.replies].some(message => message.outerRange === shell));
          if (!otherUsesShell) {
            deletedShells.add(shell);
            replace(shell.start, shell.start + 2, '');
            replace(shell.end - 2, shell.end, '');
          }
        }
      }
    }
  }
  if (edits.length && token.anchorRange && !pending) {
    const { start, end } = token.anchorRange;
    replace(start, end, token.anchorText);
  }
  return { ...unchanged(token), text: applyEdits(token.raw, edits) };
}

/** Validate all edits (integer, in-bounds, non-overlapping, expected matches). */
export function validateEdits(source, edits) {
  const sorted = [...edits].sort((a, b) => b.from - a.from);
  let boundary = source.length;
  for (const edit of sorted) {
    if (!Number.isInteger(edit.from) || !Number.isInteger(edit.to) ||
        edit.from < 0 || edit.to < edit.from || edit.to > boundary ||
        source.slice(edit.from, edit.to) !== edit.expected) {
      throw new ResolutionError('invalid or overlapping range');
    }
    boundary = edit.from;
  }
  return sorted;
}

export function applyEdits(source, edits) {
  const sorted = validateEdits(source, edits);
  let out = source;
  for (const edit of sorted) out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
  return out;
}

export function applyResolutionEdits(source, tokens, decision, mode) {
  return applyEdits(source, tokens.map(token => resolveTokenEdit(token, decision, mode)));
}

export function acceptAll(source, tokens, mode) {
  return applyResolutionEdits(source, tokens, 'accept', mode);
}

export function rejectAll(source, tokens, mode) {
  return applyResolutionEdits(source, tokens, 'reject', mode);
}

/** Strip one unit's syntax, keeping/replacing content per contract. */
export function stripToken(token) {
  switch (token.type) {
    case 'addition': return { from: token.from, to: token.to, text: token.text, expected: token.raw };
    case 'deletion': return { from: token.from, to: token.to, text: '', expected: token.raw };
    case 'substitution': return { from: token.from, to: token.to, text: token.newText, expected: token.raw };
    case 'highlight': return { from: token.from, to: token.to, text: token.text, expected: token.raw };
    default: throw new ResolutionError(`strip unsupported: ${token.type}`);
  }
}

/**
 * Range used when removing a token's syntax entirely. When the token carries
 * an outer shell (`~~` for handled items, `{{ }}` for footnote comments) the
 * shell must go too, otherwise Clean Text leaves stray `~~` or `{}`.
 */
function cleanRange(token) {
  const from = Number.isInteger(token.outerFrom) ? token.outerFrom : token.from;
  const to = Number.isInteger(token.outerTo) ? token.outerTo : token.to;
  return { from, to, expected: token.expectedOuter ?? null };
}

/** Traditional "accept all" plain-text projection used by Copy Clean Text. */
function cleanTextAllSorted(source, tokens) {
  const edits = tokens.map(token => {
    if (token.handled || (token.reviewWrapped && token.type !== 'comment')) {
      const { from, to } = cleanRange(token);
      return { from, to, text: '', expected: source.slice(from, to) };
    }
    switch (token.type) {
      case 'addition': {
        const range = token.reviewWrapped || token.footnote ? cleanRange(token) : null;
        return range
          ? { from: range.from, to: range.to, text: token.text, expected: source.slice(range.from, range.to) }
          : { from: token.from, to: token.to, text: token.text, expected: token.raw };
      }
      case 'deletion': {
        const range = token.reviewWrapped || token.footnote ? cleanRange(token) : null;
        return range
          ? { from: range.from, to: range.to, text: '', expected: source.slice(range.from, range.to) }
          : { from: token.from, to: token.to, text: '', expected: token.raw };
      }
      case 'substitution': {
        const range = token.reviewWrapped || token.footnote ? cleanRange(token) : null;
        return range
          ? { from: range.from, to: range.to, text: token.newText, expected: source.slice(range.from, range.to) }
          : { from: token.from, to: token.to, text: token.newText, expected: token.raw };
      }
      case 'highlight': {
        const range = token.reviewWrapped || token.footnote ? cleanRange(token) : null;
        return range
          ? { from: range.from, to: range.to, text: token.text, expected: source.slice(range.from, range.to) }
          : { from: token.from, to: token.to, text: token.text, expected: token.raw };
      }
      case 'comment':
        return token.threads ? resolveComment(token, 'delete', 'modify')
          : { from: token.from, to: token.to, text: token.anchorText ?? '', expected: token.raw };
      default: throw new ResolutionError(`clean unsupported: ${token.type}`);
    }
  });
  return applyEdits(source, edits);
}

/** Traditional Clean Text entry point. */
export function cleanTextAll(source, tokens) {
  return cleanTextAllSorted(source, [...tokens].sort((a, b) => a.from - b.from));
}

/**
 * Accepted View projection for the side panel. Same accept-content decisions
 * as cleanTextAll, but expressed as a list of display segments so the panel can
 * keep card/type styling. It never touches the document.
 */
export function projectAccepted(source, tokens) {
  const sorted = [...tokens].sort((a, b) => a.from - b.from);
  const segments = [];
  let cursor = 0;
  for (const token of sorted) {
    // A token may sit inside a shell (`~~` for handled, `{{ }}` for a footnote
    // comment); the preview must consume the whole shell, not just the markup.
    const start = Number.isInteger(token.outerFrom) ? token.outerFrom : token.from;
    const end = Number.isInteger(token.outerTo) ? token.outerTo : token.to;
    if (start > cursor) segments.push({ kind: 'text', text: source.slice(cursor, start) });
    if (token.handled || (token.reviewWrapped && token.type !== 'comment')) {
      cursor = end;
      continue;
    }
    switch (token.type) {
      case 'addition': segments.push({ kind: 'inserted', text: token.text }); break;
      case 'deletion': segments.push({ kind: 'removed', text: token.oldText }); break;
      case 'substitution': segments.push({ kind: 'replaced', text: token.newText }); break;
      case 'highlight': segments.push({ kind: 'highlight', text: token.text }); break;
      case 'comment': {
        const text = token.threads ? resolveComment(token, 'delete', 'modify').text : token.anchorText;
        if (text) segments.push({ kind: 'text', text });
        break;
      }
      default: throw new ResolutionError(`project unsupported: ${token.type}`);
    }
    cursor = end;
  }
  if (cursor < source.length) segments.push({ kind: 'text', text: source.slice(cursor) });
  const pending = sorted.filter(token => !token.reviewWrapped && !token.handled);
  const removed = pending.filter(t => t.type === 'deletion').length;
  // The panel copies this value, so it must equal the traditional accept-all
  // projection (FR-11). Derive it from the same clean pass, not from segments.
  return {
    segments,
    cleanText: cleanTextAllSorted(source, sorted),
    stats: { deletions: removed, comments: pending.filter(t => t.type === 'comment').length },
  };
}

/** Compose both panel projections from the normalized document snapshot. */
export function projectReviewDocument(index, blocks) {
  const byBlock = itemsByBlock(index);
  const segments = [];
  const cleanParts = [];
  const stats = { deletions: 0, comments: 0 };
  let previousSource;
  for (const { blockId, source } of selectBlocks(blocks)) {
    if (previousSource !== undefined && !/[\r\n]$/u.test(previousSource) && !/^[\r\n]/u.test(source)) {
      segments.push({ kind: 'text', text: '\n' });
      cleanParts.push('\n');
    }
    const projected = projectAccepted(source, tokensFromItems(source, byBlock.get(blockId) ?? []));
    for (const segment of projected.segments) segments.push(segment);
    cleanParts.push(projected.cleanText);
    stats.deletions += projected.stats.deletions;
    stats.comments += projected.stats.comments;
    previousSource = source;
  }
  return { segments, stats, cleanText: cleanParts.join('') };
}

// `markThread`/`stripComment` were V1-era wrappers with no V2 caller: the
// thread-level handled projection is `markThreadHandled` (thread.js) and the
// cursor strip path is `planCursorOp` (transaction.js). Removed so the module
// exposes only the operations the panel and Worker actually use.
export { splitThreadRaw };
