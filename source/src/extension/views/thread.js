// Comment thread construction, lazy-ID upgrade and payload fidelity.
//
// Rules (contracts/review-markup.md, review-model.md, ADR-007):
// - A new selection-anchored comment starts WITHOUT an rc-ID; the first reply
//   upgrades the first comment and the reply to a shared rc-ID.
// - A standalone (anchorless) comment is created WITH an rc-ID immediately.
// - Existing messages are written back from their raw payload; only the
//   metadata actually being edited is rebuilt.
// - All host side effects (storage, editor, clipboard) live elsewhere.

import { formatInsertedCommentTime, isCommentDateSlot } from './comment-time.js';
import { isEscaped } from './markdown.js';

const STRIKE = '~~';
const EXPLICIT_TYPE = /^[ \t]*(ASK|EDIT|PRAISE|NOTE)[ \t]*:[ \t]?/u;
export const SELECTABLE_TYPE_TAGS = Object.freeze(['ASK', 'EDIT', 'PRAISE', 'NOTE']);
const TYPE_TAGS = [...SELECTABLE_TYPE_TAGS, 'REPLY'];

/** Escape a comment body/author for single-line storage. */
export function escapeComment(text) {
  return String(text ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/\|/gu, '\\|')
    .replace(/\r\n?/gu, '\n')
    .replace(/\n/gu, '\\n');
}

/** Symmetric inverse of escapeComment. */
export function unescapeComment(text) {
  let out = '';
  const src = String(text ?? '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      const next = src[i + 1];
      if (next === 'n') { out += '\n'; i += 1; continue; }
      if (next === '|' || next === '\\') { out += next; i += 1; continue; }
    }
    out += ch;
  }
  return out;
}

function reserveShortId(prefix, used) {
  if (typeof globalThis.crypto?.getRandomValues !== 'function') throw new Error('id-unavailable');
  const bytes = new Uint8Array(3);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    globalThis.crypto.getRandomValues(bytes);
    const id = prefix + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    if (used?.has(id)) continue;
    used?.add(id);
    return id;
  }
  throw new Error('id-unavailable');
}

export function newThreadId(used) {
  return reserveShortId('rc-', used);
}

export function newMessageId(used) {
  return reserveShortId('m-', used);
}

export function validateMeta({ author, type }) {
  const a = String(author ?? '').trim();
  const t = String(type ?? '').trim();
  if (!a) return 'empty-author';
  if (!t) return 'empty-type';
  // Author and type must not smuggle separators of the metadata grammar.
  if (/[|\\{}\r\n]/u.test(a) || /[|\\{}\r\n]/u.test(t) || t.includes(':')) return 'metadata-syntax';
  return null;
}

function pipePositions(source, escaped, count) {
  const positions = [];
  for (let offset = source.indexOf('|'); offset >= 0; offset = source.indexOf('|', offset + 1)) {
    if (isEscaped(source, offset) !== escaped) continue;
    positions.push(offset);
    if (positions.length === count) break;
  }
  return positions;
}

function threadFields(source, escaped) {
  const separators = pipePositions(source, escaped, 3);
  if (separators.length !== 3) return null;
  const [first, second, third] = separators;
  const separatorWidth = escaped ? 2 : 1;
  const rcId = source.slice(0, first + 1 - separatorWidth).trim();
  const author = source.slice(first + 1, second + 1 - separatorWidth).trim();
  const date = source.slice(second + 1, third + 1 - separatorWidth);
  const colon = source.indexOf(':', third + 1);
  const typeSlot = colon >= 0 ? source.slice(third + 1, colon) : '';
  const label = typeSlot.trim();
  const reference = /^(.*?)\[mid=(m-[a-z0-9-]+)(?:;to=(m-[a-z0-9-]+))?(?:;kind=(ASK|EDIT|PRAISE|NOTE))?\]$/u.exec(label);
  const type = reference ? reference[1] : label;
  if (!/^rc-[^|\r\n]+$/u.test(rcId) || !type) return null;
  const typeStart = third + 1 + typeSlot.length - typeSlot.trimStart().length;
  const rawBody = source.slice(colon + 1).trimStart();
  return {
    format: 'rc-pipe', rcId, author, date, type,
    ...(reference ? { messageId: reference[2], replyTo: reference[3] } : {}),
    ...(type === 'REPLY' && reference?.[4] ? { replyCategory: reference[4] } : {}),
    payloadFields: { typeStart, typeEnd: typeStart + type.length, bodyStart: source.length - rawBody.length },
    body: unescapeComment(rawBody),
  };
}

function explicitTypeFields(source, offset) {
  const tag = EXPLICIT_TYPE.exec(source.slice(offset));
  if (!tag) return null;
  const type = tag[1];
  const typeStart = offset + tag[0].indexOf(type);
  const bodyStart = offset + tag[0].length;
  return {
    type, body: unescapeComment(source.slice(bodyStart)),
    payloadFields: { typeStart, typeEnd: typeStart + type.length, bodyStart },
  };
}

function shortCommentFields(source, escaped) {
  const [first, second] = pipePositions(source, escaped, 2);
  if (first === undefined) return null;
  const backslash = Number(escaped);
  const author = source.slice(0, first - backslash).trim();
  if (!author || (escaped && /[|\\]/u.test(author))) return null;
  const dateSlot = second === undefined ? '' : source.slice(first + 1, second - backslash);
  const date = isCommentDateSlot(dateSlot) ? dateSlot : '';
  const fields = explicitTypeFields(source, (date ? second : first) + 1);
  if (!fields) return null;
  if (escaped) fields.payloadFields.escapedSeparator = true;
  return { format: 'rc-pipe', rcId: null, author, date, ...fields };
}

/** Parse an unwrapped payload for indexing and serialization. */
export function parseCommentPayload(source, { inTable = false } = {}) {
  const threaded = threadFields(source, false) ?? threadFields(source, true);
  if (threaded) return threaded;
  const metadataInvalid = source.trimStart().startsWith('rc-') && source.includes('|');
  if (!metadataInvalid) {
    const fields = explicitTypeFields(source, 0);
    if (fields) return { format: 'native', ...fields };
    const short = shortCommentFields(source, false) ?? shortCommentFields(source, true);
    if (short) return short;
  }
  return { format: 'native', body: inTable && !metadataInvalid ? unescapeComment(source) : source, metadataInvalid };
}

/** Parse the inner payload of one `{>>...<<}` block. */
export function parseCommentMeta(rawInner, options) {
  const reviewWrapped = rawInner.length >= 4 && rawInner.startsWith(STRIKE) && rawInner.endsWith(STRIKE);
  const text = reviewWrapped ? rawInner.slice(2, -2) : rawInner;
  return {
    rcId: null, author: null, date: null, type: 'NOTE',
    ...parseCommentPayload(text, options), reviewWrapped,
  };
}

/** Build the inner payload string for one comment. */
function messageReference(messageId, replyTo, replyCategory) {
  return messageId ? `[mid=${messageId}${replyTo ? `;to=${replyTo}` : ''}${replyCategory ? `;kind=${replyCategory}` : ''}]` : '';
}

const commentPipe = inTable => inTable ? '\\|' : '|';

function buildPayload({ rcId, author, date, type, body, reviewWrapped, messageId, replyTo, replyCategory }, inTable) {
  const parts = [];
  if (rcId) parts.push(rcId);
  if (rcId || author || date) parts.push(escapeComment(author));
  // Date slot rules (ADR-007): with an rc-ID the slot is always present (may be
  // empty); without an rc-ID it is present only when a date is set.
  if (rcId) {
    parts.push(date ?? '');
  } else if (date) {
    parts.push(date);
  }
  const pipe = commentPipe(inTable);
  const head = `${parts.join(pipe)}${parts.length ? pipe : ''}${type}${messageReference(messageId, replyTo, replyCategory)}: `;
  const content = head + escapeComment(body ?? '');
  return reviewWrapped && content ? `${STRIKE}${content}${STRIKE}` : content;
}

export function buildCommentMarkup(fields, { inTable = false } = {}) {
  return `{>>${buildPayload(fields, inTable)}<<}`;
}

export function buildPlainCommentMarkup(author, type, body) {
  return buildCommentMarkup({ rcId: null, author, date: null, type, body });
}

/** Anchorless comment created WITH an rc-ID immediately (ADR-007). */
export function buildStandaloneCommentMarkup(author, type, { id = newThreadId(), now = new Date(), commentTime = true, commentDateTimeFormat, body = '', inTable = false } = {}) {
  return buildCommentMarkup({
    rcId: id, author, date: commentTime ? formatInsertedCommentTime(now, commentDateTimeFormat) : '', type, body,
  }, { inTable });
}

/** Selection-anchored comment starts WITHOUT an rc-ID (ADR-007). */
export function buildAnchoredCommentMarkup(selection, author, type, body, { now = new Date(), commentTime = true, commentDateTimeFormat, inTable = false } = {}) {
  return `{==${selection}==}${buildCommentMarkup({
    rcId: null, author, date: commentTime ? formatInsertedCommentTime(now, commentDateTimeFormat) : '', type, body: body ?? '',
  }, { inTable })}`;
}

/** Split a raw thread (optional outer ~~, optional `{==..==}`, 1+ comment blocks). */
export function splitThreadRaw(originalRaw, options) {
  let rest = originalRaw ?? '';
  let outer = '';
  if (rest.length >= 4 && rest.startsWith(STRIKE) && rest.endsWith(STRIKE)) {
    const inner = rest.slice(2, -2);
    if (inner.startsWith('{')) { outer = STRIKE; rest = inner; }
  }
  let highlight = '';
  const hl = rest.match(/^\{==([\s\S]*?)==\}/u);
  if (hl) { highlight = hl[0]; rest = rest.slice(hl[0].length); }
  const blocks = [];
  const re = /\{>>([\s\S]*?)<<\}/gu;
  let end = 0;
  for (const match of rest.matchAll(re)) {
    const rawInner = match[1];
    blocks.push({ separator: rest.slice(end, match.index), rawInner, ...parseCommentMeta(rawInner, options) });
    end = match.index + match[0].length;
  }
  return { outer, highlight, blocks };
}

function withThreadId(block, id, inTable) {
  if (block.rcId) return `{>>${block.rawInner}<<}`;
  const lead = block.reviewWrapped ? STRIKE : '';
  const core = block.rawInner.slice(lead.length);
  const escaped = block.payloadFields?.escapedSeparator === true;
  const separator = commentPipe(inTable || escaped);
  if (block.author !== null) {
    const [first, second] = pipePositions(core, escaped, block.date ? 2 : 1);
    const author = core.slice(0, first - Number(escaped));
    const date = block.date ? core.slice(first + 1, second - Number(escaped)) : '';
    const rest = core.slice((block.date ? second : first) + 1);
    return `{>>${lead}${[id, author, date, rest].join(separator)}<<}`;
  }
  if (block.payloadFields) return `{>>${lead}${id}${separator.repeat(3)}${core}<<}`;
  return buildCommentMarkup({ ...block, rcId: id }, { inTable });
}

/** Add a reply, assigning a shared rc-ID on first reply (lazy upgrade). */
function linkedThreadBlock(block, threadId, messageId, inTable) {
  const raw = withThreadId(block, threadId, inTable);
  if (!messageId || block.messageId) return raw;
  const { payloadFields, reviewWrapped } = parseCommentMeta(raw.slice(3, -3));
  const offset = payloadFields.typeEnd + (reviewWrapped ? 5 : 3);
  return raw.slice(0, offset) + messageReference(messageId) + raw.slice(offset);
}

export function buildThreadMarkupWithReply(originalRaw, replyAuthor, replyBody, { now = new Date(), id, commentTime = true, commentDateTimeFormat, reference, inTable = false } = {}) {
  const { outer, highlight, blocks } = splitThreadRaw(originalRaw, { inTable });
  const hasId = blocks.some(b => b.rcId);
  const threadId = hasId ? blocks.find(b => b.rcId).rcId : (id ?? newThreadId());
  const date = commentTime ? formatInsertedCommentTime(now, commentDateTimeFormat) : '';
  const parts = [];
  if (highlight) parts.push(highlight);
  if (blocks.length === 0) {
    parts.push(buildCommentMarkup({ rcId: threadId, author: replyAuthor, date, type: 'NOTE', body: '', reviewWrapped: false }, { inTable }));
  } else {
    blocks.forEach((block, index) => parts.push(block.separator,
      linkedThreadBlock(block, threadId, index === reference?.targetIndex ? reference.targetId : null, inTable)));
  }
  parts.push(buildCommentMarkup({ rcId: threadId, author: replyAuthor, date, type: 'REPLY', body: replyBody,
    messageId: reference?.messageId, replyTo: reference?.targetId, replyCategory: reference?.replyCategory, reviewWrapped: false }, { inTable }));
  const body = parts.join('');
  return outer ? `${outer}${body}${outer}` : body;
}

/** Edit an indexed comment while preserving the byte spelling of untouched fields. */
export function rewriteIndexedComment(raw, comment, type, body, { inTable = false, replyCategory, messageId } = {}) {
  const changedType = (type ?? '') !== (comment.type ?? '');
  if (changedType && !SELECTABLE_TYPE_TAGS.includes(type)) return null;
  const changedBody = body !== comment.body;
  const changedCategory = replyCategory !== undefined && replyCategory !== comment.replyCategory;
  if (changedCategory && (comment.type !== 'REPLY' || changedType || !comment.rcId ||
      !SELECTABLE_TYPE_TAGS.includes(replyCategory) || !(comment.messageId ?? messageId))) return null;
  if (!changedType && !changedBody && !changedCategory) return raw;
  const start = comment.reviewWrapped ? 5 : 3;
  const end = raw.length - start;
  const fields = comment.payloadFields;
  if (!fields) {
    if (changedType) {
      if (comment.format !== 'native' || comment.metadataInvalid) return null;
      const original = raw.slice(start, end);
      const text = !changedBody && unescapeComment(original) === body ? original : escapeComment(body);
      return raw.slice(0, start) + `${type}: ${text}` + raw.slice(end);
    }
    if (inTable && comment.format === 'native' && !comment.metadataInvalid) {
      return raw.slice(0, start) + escapeComment(body) + raw.slice(end);
    }
    return /[\r\n]/u.test(body) ? null : raw.slice(0, start) + body + raw.slice(end);
  }
  const { typeStart, typeEnd, bodyStart } = fields;
  const typeFrom = start + typeStart;
  const typeTo = start + typeEnd;
  const bodyFrom = start + bodyStart;
  if (raw.slice(typeFrom, typeTo) !== comment.type || bodyFrom > end) return null;
  let suffix = raw.slice(typeTo, bodyFrom);
  if (changedCategory) {
    const previous = messageReference(comment.messageId, comment.replyTo, comment.replyCategory);
    if (!suffix.startsWith(previous) || !/^\s*:/u.test(suffix.slice(previous.length))) return null;
    suffix = messageReference(comment.messageId ?? messageId, comment.replyTo, replyCategory) + suffix.slice(previous.length);
  }
  const updated = raw.slice(0, typeFrom) + type + suffix +
    (changedBody ? escapeComment(body) : raw.slice(bodyFrom, end)) + raw.slice(end);
  // A legacy host cell can already expose unescaped separators. Escape only
  // the edited message and leave previously escaped pipes alone.
  return inTable ? updated.replace(/\|/gu, (pipe, offset) => isEscaped(updated, offset) ? pipe : '\\|') : updated;
}

/** Replace only the first comment body/type, keeping replies and raw payload. */
export function buildThreadWithNewBody(originalRaw, firstType, body, { fallbackAuthor = '审阅人' } = {}) {
  const { outer, highlight, blocks } = splitThreadRaw(originalRaw);
  const first = blocks[0];
  const parts = [];
  if (highlight) parts.push(highlight);
  parts.push(first?.separator ?? '', buildCommentMarkup({
    rcId: first?.rcId ?? null,
    author: first?.author ?? fallbackAuthor,
    date: first?.date ?? null,
    type: firstType,
    messageId: first?.messageId,
    replyTo: first?.replyTo,
    body,
    reviewWrapped: first?.reviewWrapped ?? false,
  }));
  for (const block of blocks.slice(1)) parts.push(block.separator, `{>>${block.rawInner}<<}`);
  const body2 = parts.join('');
  return outer ? `${outer}${body2}${outer}` : body2;
}

/** Replace only the reply at replyIndex (0-based among replies). */
export function buildThreadWithEditedReply(originalRaw, replyIndex, body, { fallbackAuthor = '审阅人' } = {}) {
  const { outer, highlight, blocks } = splitThreadRaw(originalRaw);
  const target = 1 + replyIndex;
  if (replyIndex < 0 || target >= blocks.length) return originalRaw;
  const first = blocks[0];
  const parts = [];
  if (highlight) parts.push(highlight);
  blocks.forEach((block, i) => {
    parts.push(block.separator);
    if (i !== target) { parts.push(`{>>${block.rawInner}<<}`); return; }
    parts.push(buildCommentMarkup({
      rcId: block.rcId ?? first?.rcId ?? null,
      author: block.author ?? fallbackAuthor,
      date: block.date,
      type: 'REPLY',
      messageId: block.messageId,
      replyTo: block.replyTo,
      replyCategory: block.replyCategory,
      body,
      reviewWrapped: block.reviewWrapped,
    }));
  });
  const body2 = parts.join('');
  return outer ? `${outer}${body2}${outer}` : body2;
}

/** Wrap every comment payload inside `raw` with ~~ (idempotent, non-destructive). */
export function wrapCommentBodies(raw) {
  return raw.replace(/\{>>(\s*)([\s\S]*?)(\s*)<<\}/gu, (match, lead, inner, trail) => {
    if (!inner.trim()) return match;
    if (inner.startsWith(STRIKE) && inner.endsWith(STRIKE)) return match;
    return `{>>${lead}${STRIKE}${inner}${STRIKE}${trail}<<}`;
  });
}

export function markThreadHandled(raw) {
  return wrapCommentBodies(raw);
}

export function isThreadReviewed(thread) {
  if (!thread.first?.reviewWrapped) return false;
  return thread.replies.every(reply => reply.reviewWrapped === true);
}

/** Validate that a rewrite only changed the intended block. */
export function validateThreadRewrite(originalRaw, rewrittenRaw, changedIndex, expectedBody) {
  const before = splitThreadRaw(originalRaw);
  const after = splitThreadRaw(rewrittenRaw);
  if (before.highlight !== after.highlight || before.outer !== after.outer) return { ok: false, reason: 'anchor' };
  if (before.blocks.length !== after.blocks.length) return { ok: false, reason: 'count' };
  for (let i = 0; i < before.blocks.length; i += 1) {
    const b = before.blocks[i];
    const a = after.blocks[i];
    if (a.messageId !== b.messageId || a.replyTo !== b.replyTo || a.replyCategory !== b.replyCategory) return { ok: false, reason: 'metadata' };
    if (i === changedIndex) {
      if (a.body !== expectedBody) return { ok: false, reason: 'content' };
      continue;
    }
    if (a.body !== b.body || a.type !== b.type || a.rcId !== b.rcId || a.author !== b.author ||
        a.date !== b.date || !!a.reviewWrapped !== !!b.reviewWrapped) return { ok: false, reason: 'metadata' };
  }
  return { ok: true };
}

/** Validate the original message payloads and the one appended reply. */
export function validateThreadAppend(originalRaw, rewrittenRaw, replyBody, reference, { inTable = false } = {}) {
  const before = splitThreadRaw(originalRaw, { inTable });
  const after = splitThreadRaw(rewrittenRaw, { inTable });
  if (before.highlight !== after.highlight || before.outer !== after.outer) return { ok: false, reason: 'anchor' };
  if (after.blocks.length !== before.blocks.length + 1) return { ok: false, reason: 'count' };
  const reply = after.blocks.at(-1);
  if (reply.body !== replyBody) return { ok: false, reason: 'content' };
  if (!reply.rcId || reply.type !== 'REPLY' || reply.reviewWrapped || reply.messageId !== reference?.messageId ||
      reply.replyTo !== reference?.targetId || reply.replyCategory !== reference?.replyCategory ||
      (reference && after.blocks[reference.targetIndex]?.messageId !== reference.targetId)) {
    return { ok: false, reason: 'metadata' };
  }
  for (let i = 0; i < before.blocks.length; i += 1) {
    const original = before.blocks[i];
    const rewritten = after.blocks[i];
    if (rewritten.body !== original.body) return { ok: false, reason: 'content' };
    if (rewritten.rcId !== reply.rcId || rewritten.separator !== original.separator ||
        `{>>${rewritten.rawInner}<<}` !== linkedThreadBlock(original, reply.rcId,
          i === reference?.targetIndex ? reference.targetId : null, inTable)) return { ok: false, reason: 'metadata' };
  }
  return { ok: true };
}

/** Write-back candidates preferring a comment-only replacement (anchor untouched). */
export function buildAnchoredThreadWritebackCandidates(threadRaw, highlightRaw, anchorText, commentKey, rewritten) {
  const candidates = [];
  const commentSource = highlightRaw && threadRaw.startsWith(highlightRaw) ? threadRaw.slice(highlightRaw.length) : commentKey;
  const commentReplacement = highlightRaw && rewritten.startsWith(highlightRaw) ? rewritten.slice(highlightRaw.length) : null;
  if (commentReplacement !== null && commentSource) candidates.push({ expected: commentSource, replacement: commentReplacement });
  candidates.push({ expected: threadRaw, replacement: rewritten });
  candidates.push({ expected: `{${anchorText}}${commentKey}`, replacement: rewritten });
  return candidates;
}

export const TYPE_TAG_LIST = TYPE_TAGS;
export const SELECTABLE_TYPE_TAG_LIST = SELECTABLE_TYPE_TAGS;
