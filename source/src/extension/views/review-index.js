import { footnoteDefinition, inlineExclusions, isEscaped, isTableBlock, scanRanges, selectBlocks } from './markdown.js';
import { parseCommentPayload } from './thread.js';

const markers = new Map([
  ['{++', { kind: 'addition', closer: '++}' }],
  ['{--', { kind: 'deletion', closer: '--}' }],
  ['{~~', { kind: 'substitution', closer: '~~}' }],
  ['{==', { kind: 'highlight', closer: '==}' }],
  ['{>>', { kind: 'comment', closer: '<<}' }],
]);
const closers = new Set([...markers.values()].map(marker => marker.closer));

function textRange(block, start, end) {
  return { blockId: block.blockId, start, end };
}

function namedOpener(source, start, end) {
  const candidate = /[ \t]*([a-zA-Z][\w-]*)(?=[ \t=]|>>)/yu;
  candidate.lastIndex = start + 1;
  const key = candidate.exec(source);
  if (!key || (source.startsWith('>>', candidate.lastIndex) && !['author', 'date'].includes(key[1]))) return null;
  let quote = false;
  let firstSeparator = -1;
  for (let offset = candidate.lastIndex; offset < end; offset += 1) {
    const character = source[offset];
    if (!quote && source.startsWith('<<}', offset) && offset + 3 <= end) {
      return { bodyStart: offset, header: source.slice(start + 1, offset), invalidHeader: true };
    }
    if ((!quote && (character === '{' || character === '}')) || character === '\n' || character === '\r') break;
    if (character === '"') quote = !quote;
    if (!source.startsWith('>>', offset) || offset + 2 > end) continue;
    if (!quote) return { bodyStart: offset + 2, header: source.slice(start + 1, offset) };
    if (firstSeparator < 0) firstSeparator = offset;
    offset += 1;
  }
  if (quote && firstSeparator >= 0) {
    return { bodyStart: firstSeparator + 2, header: source.slice(start + 1, firstSeparator) };
  }
  return null;
}

function findMarkers(source, start, end, exclusions) {
  const openings = [];
  const stacks = new Map([...closers].map(closer => [closer, []]));
  let excluded = 0;
  for (let offset = start; offset + 3 <= end; offset += 1) {
    while (exclusions[excluded]?.[1] <= offset) excluded += 1;
    const exclusion = exclusions[excluded];
    if (exclusion && exclusion[0] <= offset) {
      offset = exclusion[1] - 1;
      continue;
    }

    const first = source[offset];
    if (!'{+-~=<'.includes(first) || isEscaped(source, offset)) continue;
    const token = source.slice(offset, offset + 3);
    if (first === '{') {
      const standard = markers.get(token);
      const named = standard ? null : namedOpener(source, offset, Math.min(end, exclusion?.[0] ?? end));
      const marker = standard ?? (named ? markers.get('{>>') : null);
      if (!marker) continue;
      const opening = { ...marker, ...named, start: offset, bodyStart: named?.bodyStart ?? offset + 3 };
      openings.push(opening);
      stacks.get(marker.closer).push(opening);
      offset = opening.bodyStart - 1;
    } else if (closers.has(token)) {
      const opening = stacks.get(token).pop();
      if (opening) {
        opening.bodyEnd = offset;
        opening.end = offset + 3;
        offset += 2;
      }
    }
  }
  return openings;
}

function namedFields(header) {
  const attribute = /[ \t]*([a-zA-Z][\w-]*)[ \t]*=[ \t]*"([^"\r\n]*)"/yu;
  const fields = {};
  while (attribute.lastIndex < header.length) {
    const start = attribute.lastIndex;
    if (/^[ \t]*$/u.test(header.slice(start))) break;
    if (start > 0 && !/[ \t]/u.test(header[start])) return null;
    const match = attribute.exec(header);
    if (!match || !['author', 'date'].includes(match[1]) || Object.hasOwn(fields, match[1])) return null;
    fields[match[1]] = match[2];
  }
  return Object.keys(fields).length ? fields : null;
}

function markerValue(block, opening, diagnose) {
  const { start, end, kind, header, invalidHeader, bodyStart, bodyEnd } = opening;
  const range = textRange(block, start, end);
  const body = block.source.slice(bodyStart, bodyEnd);
  if (kind === 'comment') {
    if (header !== undefined) {
      const fields = !invalidHeader && namedFields(header);
      if (fields) return { kind, range, comment: { format: 'named-attributes', ...fields, body, range } };
      diagnose('INVALID_METADATA', range);
      return null;
    }
    // A handled comment wraps its whole payload in `~~`. Strip it before
    // parsing so the ID, thread grouping and body are unchanged by styling
    // (contracts/review-markup: handled must not change semantics).
    const wrapped = body.length >= 4 && body.startsWith('~~') && body.endsWith('~~');
    const inner = wrapped ? body.slice(2, -2) : body;
    const mark = wrapped ? { reviewWrapped: true } : {};
    const comment = parseCommentPayload(inner, { inTable: isTableBlock(block.kind) });
    if (comment.metadataInvalid) diagnose('INVALID_METADATA', range);
    return { kind, range, comment: { ...comment, ...mark, range } };
  }
  if (kind === 'addition') return { kind, range, newText: body };
  if (kind === 'deletion') return { kind, range, oldText: body };
  if (kind === 'highlight') return { kind, range, anchorText: body };

  let separator = -1;
  for (let offset = body.indexOf('~>'); offset >= 0; offset = body.indexOf('~>', offset + 2)) {
    if (isEscaped(body, offset)) continue;
    if (separator !== -1) {
      diagnose('INVALID_MARKER', range);
      return null;
    }
    separator = offset;
  }
  if (separator === -1) {
    diagnose('INVALID_MARKER', range);
    return null;
  }
  return { kind, range, oldText: body.slice(0, separator), newText: body.slice(separator + 2) };
}

function footnoteKey(label) {
  return label.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function footnotePairs(block, start, end, excluded, definitions, diagnose) {
  const { source } = block;
  const pairs = [];
  let exclusionIndex = 0;
  let open = -1;
  for (let offset = source.indexOf('==', start); offset >= 0 && offset + 2 <= end; offset = source.indexOf('==', offset + 2)) {
    while (excluded[exclusionIndex]?.[1] <= offset) exclusionIndex += 1;
    const exclusion = excluded[exclusionIndex];
    if ((exclusion && exclusion[0] < offset + 2) || isEscaped(source, offset)) continue;
    if (source[offset - 1] === '=' || source[offset + 2] === '=' || source[offset - 1] === '{' || source[offset + 2] === '}') continue;
    if (open < 0) {
      open = offset;
      continue;
    }

    const after = offset + 2;
    const previous = open;
    open = -1;
    if (previous + 2 === offset || !source.startsWith('[^', after)) continue;
    const reference = /\[\^([^\]\r\n]+)\]/yu;
    reference.lastIndex = after;
    const match = reference.exec(source);
    const referenceEnd = reference.lastIndex;
    if (!match || referenceEnd > end) continue;

    const range = textRange(block, after, referenceEnd);
    const labels = definitions.get(footnoteKey(match[1]));
    if (labels?.length !== 1) {
      diagnose(labels ? 'FOOTNOTE_AMBIGUOUS' : 'FOOTNOTE_MISSING', range);
    } else {
      pairs.push({
        kind: 'comment', range: textRange(block, previous, after),
        anchorText: source.slice(previous + 2, offset),
        comment: { format: 'footnote', body: labels[0], footnoteLabel: match[1], range },
      });
    }
    offset = referenceEnd - 2;
  }
  return pairs;
}

function scanSegment(block, start, end, definitions, diagnose) {
  const exclusions = inlineExclusions(block.source, start, end);
  const openings = findMarkers(block.source, start, end, exclusions);
  const marks = [];
  const occupied = [];
  for (let position = 0; position < openings.length; position += 1) {
    const opening = openings[position];
    if (opening.end === undefined) {
      const next = openings[position + 1]?.start ?? end;
      diagnose(opening.header !== undefined && !namedFields(opening.header) ? 'INVALID_METADATA' : 'INVALID_MARKER',
        textRange(block, opening.start, next));
      occupied.push([opening.start, opening.bodyStart]);
      continue;
    }
    let after = opening.end;
    if (openings[position + 1]?.start < after) {
      while (openings[position + 1]?.start < after) {
        position += 1;
        after = Math.max(after, openings[position].end ?? after);
      }
      diagnose('INVALID_MARKER', textRange(block, opening.start, after));
    } else {
      const mark = markerValue(block, opening, diagnose);
      if (mark) marks.push(mark);
    }
    occupied.push([opening.start, after]);
  }

  const pairs = definitions ? footnotePairs(block, start, end,
    [...exclusions, ...occupied].sort((left, right) => left[0] - right[0]), definitions, diagnose) : [];
  // Recognize only complete shells containing a mark or a horizontal comment run.
  const source = block.source;
  const delimiter = offset => offset >= start && offset + 2 <= end && source.startsWith('~~', offset) && !isEscaped(source, offset);
  let cursor = start;
  let exclusionIndex = 0;
  let ordinaryStrike = false;
  function advanceOrdinary(until) {
    for (; cursor < until; cursor += 1) {
      while (exclusions[exclusionIndex]?.[1] <= cursor) exclusionIndex += 1;
      if (exclusions[exclusionIndex]?.[0] <= cursor) {
        cursor = exclusions[exclusionIndex][1] - 1;
        continue;
      }
      if (!delimiter(cursor)) continue;
      if (ordinaryStrike && /\S/u.test(source[cursor - 1] ?? '')) ordinaryStrike = false;
      else if (!ordinaryStrike && /\S/u.test(source[cursor + 2] ?? '')) ordinaryStrike = true;
      cursor += 1;
    }
  }
  for (let first = 0; first < marks.length; first += 1) {
    const head = marks[first];
    const from = head.range.start - 2;
    advanceOrdinary(from);
    if (head.kind === 'substitution' || !delimiter(from) || cursor > from || ordinaryStrike) {
      advanceOrdinary(head.range.start);
      cursor = head.range.end;
      continue;
    }
    let last = first;
    if (head.comment) {
      while (!delimiter(marks[last].range.end) && marks[last + 1]?.comment &&
        /^[ \t]*$/u.test(source.slice(marks[last].range.end, marks[last + 1].range.start))) last += 1;
    }
    const close = marks[last].range.end;
    if (!delimiter(close)) {
      advanceOrdinary(head.range.start);
      cursor = head.range.end;
      continue;
    }
    const outerRange = textRange(block, from, close + 2);
    cursor = outerRange.end;
    for (let i = first; i <= last; i += 1) {
      marks[i].outerRange = outerRange;
      if (marks[i].comment) Object.assign(marks[i].comment, { reviewWrapped: true, outerRange });
    }
    first = last;
  }
  return [...marks, ...pairs].sort((left, right) => left.range.start - right.range.start);
}

function appendItems(items, snapshot, block, marks, section = '', entryCounts = new Map()) {
  for (let position = 0; position < marks.length; position += 1) {
    const mark = marks[position];
    const { range, comment, ...content } = mark;
    const comments = comment ? [comment] : [];
    if (mark.kind === 'highlight' || comment && comment.format !== 'footnote') {
      let tail = mark.outerRange?.end ?? range.end;
      for (let next = marks[position + 1]; next?.comment && next.comment.format !== 'footnote'; next = marks[position + 1]) {
        const previous = comments.at(-1);
        const startsAt = next.outerRange?.start ?? next.range.start;
        const sameShell = !!previous?.outerRange && previous.outerRange === next.outerRange;
        const followsThread = next.comment.type === 'REPLY' && previous?.rcId &&
          next.comment.rcId === previous.rcId && startsAt >= tail && /^[\t ]*$/u.test(block.source.slice(tail, startsAt));
        if (!sameShell && startsAt !== tail && !followsThread) break;
        comments.push(next.comment);
        tail = next.outerRange?.end ?? next.range.end;
        position += 1;
      }
    }
    const { documentSession, revision } = snapshot;
    const kind = comments.length ? 'comment' : mark.kind;
    const reviewWrapped = kind === 'comment'
      ? comments.every(c => c.reviewWrapped === true)
      : !!mark.outerRange;
    const anchorIsHighlight = kind === 'comment' && mark.kind === 'highlight';
    items.push({
      ...content, kind, reviewWrapped, anchorIsHighlight, section,
      id: JSON.stringify([documentSession, revision, range.blockId, range.start]),
      entryKey: entryKeyFor(block, range, kind, comments, entryCounts),
      anchor: { documentSession, revision, range, expectedText: block.source.slice(range.start, range.end) },
      comments,
      threads: groupThreads(comments, block.source),
    });
  }
}

/**
 * Split one card's comments into linear threads (contracts/review-model.md):
 * - a comment starts a new thread unless it shares an rc-ID with the previous
 *   comment AND is directly adjacent to it (only spaces/tabs between ranges,
 *   same block, which is guaranteed because they are card siblings);
 * - comments without an rc-ID never merge, so adjacent plain comments stay
 *   independent threads instead of being guessed as replies.
 * Returns [{ first, replies }].
 */
function groupThreads(comments, source) {
  const threads = [];
  for (const comment of comments) {
    const previous = threads.at(-1);
    const prevLast = previous?.replies.at(-1) ?? previous?.first;
    if (prevLast && previous.first.type !== 'REPLY' && comment.type === 'REPLY' &&
      comment.rcId && prevLast.rcId === comment.rcId &&
      /^[\t ]*$/u.test(source.slice(prevLast.range.end, comment.range.start))) {
      previous.replies.push(comment);
    } else {
      threads.push({ first: comment, replies: [] });
    }
  }
  return threads;
}

// Stable UI identity (contracts/review-model.md): not the display number, not
// the body, and not the currently selected comment type. A thread with an rc-ID
// keys by that id; otherwise a semantic key from the anchored text + block +
// author, with a same-key occurrence index so identical items stay distinct.
function entryKeyFor(block, range, kind, comments, counts) {
  const first = comments[0];
  if (first?.rcId) return 'thread:' + first.rcId;
  const anchorText = block.source.slice(range.start, range.end);
  const author = first?.author ?? '';
  const base = 'item:' + kind + '|' + block.blockId + '|' + anchorText + '|' + author;
  // Keys are assigned as base, base#1, base#2..., so the number of already
  // assigned keys for this base is exactly the occurrence index. Counting
  // through the accumulated items made this O(n^2) on large documents.
  const n = counts.get(base) ?? 0;
  counts.set(base, n + 1);
  return n === 0 ? base : base + '#' + n;
}

// The view can yield between blocks. The synchronous public API uses the same steps.
export function* indexDocumentSteps(snapshot, { footnoteCommentsEnabled = true } = {}) {
  const { documentSession, revision } = snapshot;
  const items = [];
  const diagnostics = [];
  const blocks = selectBlocks(snapshot.blocks);
  const definitions = footnoteCommentsEnabled ? new Map() : null;
  const definitionBlocks = new Set();
  for (const block of blocks) {
    const note = footnoteDefinition(block);
    if (note) {
      definitionBlocks.add(block.blockId);
      if (definitions) {
        const key = footnoteKey(note.label);
        const matches = definitions.get(key) ?? [];
        matches.push(note.body);
        definitions.set(key, matches);
      }
    }
    yield;
  }
  let section = '';
  let pendingNumber = 0;
  let handledNumber = 0;
  // Shared occurrence counters keep entryKey assignment O(1) per item.
  const entryCounts = new Map();
  for (const block of blocks) {
    // FR-03: track the nearest preceding heading as the item's section.
    const isHeading = /^h[1-6]$/iu.test(block.kind) ||
      (typeof block.source === 'string' && /^\s{0,3}#{1,6}\s/u.test(block.source));
    if (isHeading) {
      const title = String(block.source ?? '').replace(/^\s{0,3}#{1,6}\s*/u, '').trim();
      section = title || section;
    }
    if (!definitionBlocks.has(block.blockId)) {
      const local = [];
      const diagnose = (code, range) => local.push({ code, range });
      const firstItem = items.length;
      for (const [start, end] of scanRanges(block)) {
        appendItems(items, snapshot, block, scanSegment(block, start, end, definitions, diagnose), section, entryCounts);
      }
      for (let i = firstItem; i < items.length; i += 1) {
        const item = items[i];
        item.viewNumber = item.reviewWrapped ? ++handledNumber : ++pendingNumber;
      }
      local.sort((left, right) => left.range.start - right.range.start);
      for (const diagnostic of local) diagnostics.push(diagnostic);
    }
    yield;
  }
  // FR-04 / contracts/review-markup: a thread ID must have exactly one root in
  // one block. Duplicate roots and orphan replies make write-back unsafe, so
  // the thread is diagnosed and the panel disables its actions.
  // Mark affected cards so the panel hides their write actions; an ambiguous
  // thread shape must never be written back (contracts/review-markup.md).
  for (const item of items) item.threadInvalid = false;
  // Group comment cards by block once. Scanning every item for every diagnostic
  // was O(diagnostics * items): a hostile document with thousands of duplicate
  // thread roots spent seconds rebuilding range arrays. Block buckets keep the
  // same matching predicate while only visiting the offending block.
  const blockItems = new Map();
  const cardRanges = new Map();
  for (const item of items) {
    if (item.kind !== 'comment') continue;
    const ranges = [item.anchor.range, ...item.comments.map(c => c.range)];
    cardRanges.set(item, ranges);
    for (const blockId of new Set(ranges.map(r => r.blockId))) {
      const bucket = blockItems.get(blockId) ?? [];
      bucket.push(item);
      blockItems.set(blockId, bucket);
    }
  }
  for (const diagnostic of threadDiagnostics(items)) {
    diagnostics.push(diagnostic);
    const range = diagnostic.range;
    if (!range) continue;
    for (const item of blockItems.get(range.blockId) ?? []) {
      const ranges = cardRanges.get(item);
      if (ranges.some(r => r.blockId === range.blockId && range.start >= r.start && range.start < r.end)) {
        item.threadInvalid = true;
      }
    }
  }
  diagnostics.sort((a, b) => (a.range?.blockId ?? '').toString().localeCompare((b.range?.blockId ?? '').toString()) ||
    (a.range?.start ?? 0) - (b.range?.start ?? 0));
  return { documentSession, revision, items, diagnostics };
}

/**
 * Detect invalid thread shapes across the whole document:
 * - `duplicate-root`: the same rc-ID starts a thread more than once;
 * - `orphan-reply`: a REPLY message that has no matching root in its block;
 * - `cross-block`: the same rc-ID appears as a root in two different blocks.
 * Returns THREAD_INVALID diagnostics scoped to the offending message range.
 */
function threadDiagnostics(items) {
  const roots = new Map(); // rcId -> [{ blockId, start }]
  const orphans = [];
  for (const item of items) {
    if (item.kind !== 'comment') continue;
    for (const thread of item.threads ?? []) {
      const first = thread.first;
      if (first?.rcId && first.type !== 'REPLY') {
        const entries = roots.get(first.rcId) ?? [];
        entries.push({ blockId: first.range.blockId, start: first.range.start });
        roots.set(first.rcId, entries);
      }
      // A REPLY that begins its own thread has no preceding root: orphan.
      if (first?.type === 'REPLY') orphans.push(first);
    }
  }
  const result = [];
  for (const [rcId, entries] of roots) {
    if (entries.length > 1) {
      const blocks = new Set(entries.map(e => e.blockId));
      for (const entry of entries) {
        result.push({
          code: 'THREAD_INVALID', reason: blocks.size > 1 ? 'cross-block' : 'duplicate-root', rcId,
          range: { blockId: entry.blockId, start: entry.start, end: entry.start },
        });
      }
    }
  }
  for (const message of orphans) {
    result.push({ code: 'THREAD_INVALID', reason: 'orphan-reply', range: message.range });
  }
  const seen = new Set();
  return result.filter(d => {
    const key = [d.code, d.reason, d.rcId ?? '', d.range?.blockId, d.range?.start].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function indexDocument(snapshot, options) {
  const steps = indexDocumentSteps(snapshot, options);
  let result;
  do result = steps.next();
  while (!result.done);
  return result.value;
}
