import { actions, captureSelection, EditError, makeEdit } from './views/edit.js';
import { loadSettings, writeSettings } from './views/settings.js';
import { planSingleEdit, verifySingleEdit, runBulkTransaction, planBulkAccept, planCursorOp, BULK_SNAPSHOT_PREFIX } from './views/transaction.js';
import { COMMAND_CATALOG, assertNoForbiddenCommands, enabledCommands, commandPermitted, commandActionRecord, isPageDispatchable, CAPABILITY_KEY, capabilityRecord, defaultCapabilities } from './views/commands.js';
import { indexDocument } from './views/review-index.js';
import { isReadOnlyCommentItem, itemsByBlock, tokensFromItems } from './views/tokens.js';
import { isTableBlock, selectBlocks, uniqueBlockOffsets } from './views/markdown.js';
import { applyEdits, isRevisionKind, resolveTokenEdit, ResolutionError } from './views/resolution.js';
import { normalizeBlocks, snapshotDigest } from './views/snapshot.js';
import { buildThreadMarkupWithReply, newMessageId, newThreadId, rewriteIndexedComment, SELECTABLE_TYPE_TAGS, validateThreadAppend } from './views/thread.js';
import { BULK_VERIFY_PHASE, digest, pause, sourceSnapshotDigest } from './views/requests.js';
import { SOURCE_LINES_ACTION, mapSourceLines, sourceLineIds } from './views/source-lines.js';

/**
 * Execute a bulk accept for the whole document: read markdown, index it,
 * build the accept plan and run the transaction. Host-injectable for testing.
 */
export async function bulkAcceptFlow(api, snapshotId, current, live, decision = 'accept', verifyView) {
  const mode = startupSettings(api).resolutionMode;
  if (typeof api.document?.getBlocks !== 'function') return { status: 'failed', code: 'unsupported' };
  const markdown = await api.editor.getMarkdown();
  const blocks = normalizeBlocks(await api.document.getBlocks());
  const index = indexDocument({ documentSession: 1, revision: 1, blocks });
  const byBlock = itemsByBlock(index);
  const selected = selectBlocks(blocks);
  const offsets = uniqueBlockOffsets(markdown, selected);
  const edits = [];
  for (const block of selected) {
    const items = (byBlock.get(block.blockId) ?? []).filter(item => isRevisionKind(item.kind) && !item.reviewWrapped);
    if (!items.length) continue;
    const offset = offsets.get(block.blockId);
    if (offset === undefined) return { status: 'failed', code: 'stale' };
    const tokens = tokensFromItems(block.source, items);
    for (const edit of planBulkAccept(block.source, tokens, mode, decision).edits) {
      edits.push({ ...edit, from: edit.from + offset, to: edit.to + offset });
    }
  }
  const plan = { original: markdown, intended: applyEdits(markdown, edits), edits, count: edits.length };
  const stillCurrent = async () => startupSettings(api).resolutionMode === mode && (!current || await current());
  const result = await bulkAccept(api, plan, snapshotId, stillCurrent, live, verifyView);
  return { ...result, plan };
}

/**
 * Build the injected ports for a bulk transaction from the Typora host, then
 * run it. Kept separate so tests can pass stubs. Only invoked when G-BULK is
 * open (ADR-011); otherwise accept-all is never registered or dispatched.
 */
export async function bulkAccept(api, plan, snapshotId, current, live, verifyView) {
  const documentPath = async () => {
    const info = await api.document?.info?.();
    const path = info?.path === null ? null : info?.path || api.workspace?.activeFile;
    return typeof path === 'string' && path.trim() ? path : path === null ? null : undefined;
  };
  const path = await documentPath();
  const untitled = path === null;
  if (untitled && !verifyView) return { status: 'failed', code: 'bulk-unidentified' };
  const documentRef = untitled ? `untitled:${snapshotId}` : path;
  const ports = {
    storage: {
      set: (k, v) => api.storage.set(k, v),
      get: k => api.storage.get(k),
      remove: k => api.storage.remove(k),
    },
    editor: {
      replaceDocument: md => api.editor.replaceDocument(md),
    },
    document: {
      async identity(markdown) {
        const activePath = await documentPath();
        if (!untitled) return activePath;
        if (activePath !== null || typeof markdown !== 'string') return null;
        const hash = await snapshotDigest(await api.document.getBlocks());
        // The View captures the original document generation and compares its own current blocks.
        if (!await verifyView(hash) || await documentPath() !== null ||
            await api.editor.getMarkdown() !== markdown) return null;
        return documentRef;
      },
      read: () => api.editor.getMarkdown(),
    },
  };
  return runBulkTransaction(ports, plan, {
    snapshotId,
    documentRef,
    current,
    live,
    allowRollback: !untitled,
  });
}

/** Read the current Typora settings, falling back to defaults when unavailable. */
export function startupSettings(api = typora) {
  try {
    return loadSettings(api.settings?.get?.());
  } catch {
    return loadSettings();
  }
}

/**
 * Per-build capability states. Defaults are deliberately conservative: gated
 * write/bulk/clipboard/field capabilities stay unknown until the T001 host
 * probe records availability for the exact Typora build (ADR-011).
 */
export const CAPABILITIES = defaultCapabilities();

const commandToast = {
  'refresh-review-panel': 'CriticMarkup：请重新打开侧栏以刷新。',
  'unsupported-command': 'CriticMarkup：该能力在当前 Typora 构建上不可用。',
};

/**
 * Which capability gate a request action needs. Unknown actions need nothing
 * (they are rejected elsewhere). This is the single place that maps a write
 * intent to its gate, so inspect() can refuse before anything is planned.
 */
export function requiredGate(action) {
  if (action === 'bulk-accept') return 'G-BULK';
  if (['resolve', 'thread-replace', 'cursor-op', 'addition', 'deletion', 'highlight',
    'substitution', 'comment'].includes(action)) return 'G-WRITE';
  return null;
}

/**
 * Gate check used by the Worker before inspecting/planning a write. Gated
 * actions stay closed until the T001 probe records availability on this build;
 * unknown != available (ADR-011).
 */
export function gateOpen(action, capabilities = CAPABILITIES) {
  const gate = requiredGate(action);
  if (!gate) return true;
  const state = capabilities?.[gate];
  return state === true || state === 'available';
}

function view_log_registered(ids) {
  try { typora?.ui?.toast?.('CriticMarkup：已注册 ' + ids.length + ' 条命令'); } catch { /* best effort */ }
}

function samePosition(a, b) {
  return a?.blockId === b?.blockId && a?.offset === b?.offset;
}

/** Register enabled commands that have a panel handler. Recheck the gate on invocation. */
export function registerApprovedCommands(capabilities, register, handlers = {}) {
  const ids = enabledCommands(capabilities).filter(isPageDispatchable);
  assertNoForbiddenCommands(ids);
  const registered = [];
  for (const id of ids) {
    const raw = handlers[id] ?? (() => {});
    const guarded = async () => {
      if (!commandPermitted(id, capabilities)) return 'unsupported';
      return raw();
    };
    register(id, guarded);
    registered.push(id);
  }
  return registered;
}

function indexWorkerBlocks(blocks) {
  return indexDocument({ documentSession: 1, revision: 1, blocks: normalizeBlocks(blocks, { allowMissingSource: true }) });
}

function readOnlyRangeCode(index, { blockId, start, end }) {
  if (index.diagnostics.some(({ code, range }) => code === 'INVALID_METADATA' &&
      range.blockId === blockId && start < range.end && end > range.start)) return 'unsupported';
  const hit = index.items.find(item => isReadOnlyCommentItem(item) &&
    item.anchor.range.blockId === blockId && end > item.anchor.range.start &&
    start < (item.comments.at(-1)?.range.end ?? item.anchor.range.end));
  if (hit) return hit.threadInvalid ? 'invalid-thread' : 'unsupported';
}

function planCommentResolution(item, token, req) {
  if (!Number.isSafeInteger(req.messageStart)) return { code: 'stale' };
  const atTarget = message => message.range.start === req.messageStart;
  const thread = req.threadIndex === undefined
    ? item.threads.find(({ first, replies }) => atTarget(first) || replies.some(atTarget))
    : item.threads[req.threadIndex];
  if (!thread) return { code: 'stale' };
  const message = atTarget(thread.first) ? thread.first : thread.replies.find(atTarget);
  if (!message) return { code: 'stale' };
  if (message.reviewWrapped) return { code: 'already-handled' };
  const { start, end } = message.range;
  if ((message === thread.first && thread.replies.length) || (message.messageId &&
      thread.replies.some(reply => reply.range.start > start && reply.replyTo === message.messageId))) {
    return { code: 'orphan' };
  }
  const text = token.raw.slice(0, start - token.from) + token.raw.slice(end - token.from);
  return { code: 'range', req: { ...req, text, messageRange: { start, end } } };
}

function planReviewAction(api, source, items, req) {
  const item = items.find(entry => entry.anchor.range.start === req.reviewAnchor);
  if (!item || isReadOnlyCommentItem(item)) return { code: 'stale' };
  const revision = isRevisionKind(item.kind);
  const valid = revision ? ['accept', 'reject'].includes(req.decision)
    : (item.kind === 'comment' || item.kind === 'highlight') && ['resolve', 'delete'].includes(req.decision);
  if (!valid) return { code: 'unsupported' };
  if (item.reviewWrapped && req.decision !== 'delete') return { code: 'already-handled' };
  const [token] = tokensFromItems(source, [item]);
  if (!token || token.from !== req.start || token.to !== req.end) return { code: 'stale' };
  if (req.threadIndex !== undefined && !item.threads[req.threadIndex]) return { code: 'stale' };
  if (req.decision === 'resolve' && item.kind === 'comment') return planCommentResolution(item, token, req);
  const decision = req.decision === 'resolve' ? 'delete' : req.decision;
  const mode = revision ? startupSettings(api).resolutionMode : undefined;
  try {
    const edit = resolveTokenEdit(token, decision, mode, req.threadIndex);
    if (edit.text === edit.expected) return { code: 'already-handled' };
    return { code: 'range', req: { ...req, text: edit.text, mode } };
  } catch (error) {
    if (error instanceof ResolutionError) return { code: 'syntax' };
    throw error;
  }
}

function isCommentEdit(req) {
  return req.action === 'thread-replace' && (req.commentBody !== undefined || req.commentType !== undefined);
}

function commentEditReplacement(blocks, block, items, req) {
  if (typeof req.commentBody !== 'string' || typeof req.commentType !== 'string' || req.replyBody !== undefined) {
    return { code: 'unsupported' };
  }
  const body = req.commentBody.replace(/\r\n?/gu, '\n');
  if (!body.trim()) return { code: 'empty' };
  const atRange = ({ range }) => range.start === req.start && range.end === req.end;
  const item = items.find(entry => entry.comments.some(atRange));
  const message = item?.comments.find(atRange);
  if (!message || isReadOnlyCommentItem(item)) return { code: 'stale' };
  if (message.reviewWrapped) return { code: 'already-handled' };
  const reply = message.type === 'REPLY';
  const type = reply ? 'REPLY' : req.commentType;
  const replyCategory = reply ? req.commentType || message.replyCategory : undefined;
  if (replyCategory !== undefined && !SELECTABLE_TYPE_TAGS.includes(replyCategory)) return { code: 'metadata' };
  let messageId = message.messageId;
  if (replyCategory && !messageId) {
    try { messageId = newMessageId(new Set(item.comments.flatMap(entry => [entry.messageId, entry.replyTo]))); }
    catch (error) {
      if (error.message === 'id-unavailable') return { code: 'id-unavailable' };
      throw error;
    }
  }
  const text = rewriteIndexedComment(req.expected, message, type, body,
    { inTable: isTableBlock(block.type), replyCategory, messageId });
  if (text === null) return { code: 'syntax' };
  if (text === req.expected) return { code: 'unchanged' };
  const source = block.text.slice(0, req.start) + text + block.text.slice(req.end);
  const index = indexWorkerBlocks(blocks.map(entry => entry === block ? { ...entry, text: source } : entry));
  const end = req.start + text.length;
  const updated = index.items.find(entry => entry.anchor.range.blockId === block.id &&
    entry.comments.some(comment => comment.range.start === req.start && comment.range.end === end));
  const edited = updated?.comments.find(comment => comment.range.start === req.start && comment.range.end === end);
  const expectedBody = message.rcId && body !== message.body ? body.replace(/^[^\S\r\n]+/u, '') : body;
  if (!edited || isReadOnlyCommentItem(updated) || edited.reviewWrapped || edited.format !== message.format ||
      (edited.type ?? '') !== type || edited.body !== expectedBody || edited.replyCategory !== replyCategory ||
      edited.messageId !== messageId || edited.replyTo !== message.replyTo || edited.rcId !== message.rcId ||
      edited.author !== message.author || edited.date !== message.date) return { code: 'syntax' };
  return { text };
}

export async function inspect(api, req, capabilities = CAPABILITIES) {
  if (typeof api.document?.getBlocks !== 'function') return null;
  const blocks = await api.document.getBlocks();
  if (!blocks.length || blocks[0].id !== req.first) return null;
  // Refuse any gated write before planning it. Without this the panel buttons
  // (which are always wired to handlers) could write on an unproven build.
  if (!gateOpen(req.action, capabilities)) return { code: 'unsupported' };
  if (req.action === 'locate') {
    const targets = blocks.filter(block => block.id === req.blockId);
    const source = targets.length === 1 ? targets[0].text : undefined;
    const valid = typeof source === 'string' && Number.isSafeInteger(req.start) && Number.isSafeInteger(req.end) &&
      req.start >= 0 && req.start < req.end && req.end <= source.length &&
      await digest(source.slice(req.start, req.end)) === req.hash;
    if (!valid) return { code: 'stale', req };
    if (req.verifyCaret === true) {
      if (typeof api.editor?.getSelection !== 'function') return { code: 'unsupported' };
      const selection = await api.editor.getSelection();
      const point = { blockId: req.blockId, offset: req.start };
      const exact = selection?.anchor && selection?.focus &&
        samePosition(selection.anchor, point) && samePosition(selection.focus, point);
      return { code: exact ? 'caret-located' : 'caret-mismatch', req };
    }
    return { code: 'block', req };
  }
  if (req.action === 'resolve' || req.action === 'thread-replace') {
    const block = blocks.find(b => b.id === req.blockId);
    const reply = req.action === 'thread-replace' && typeof req.replyBody === 'string' && req.replyBody.trim();
    if (typeof block?.text !== 'string' || !Number.isSafeInteger(req.start) || !Number.isSafeInteger(req.end) ||
        req.start < 0 || req.end < req.start || req.end > block.text.length ||
        block.text.slice(req.start, req.end) !== req.expected || await digest(req.expected) !== req.hash ||
        (!reply && !isCommentEdit(req) && typeof req.text !== 'string' &&
          !(req.action === 'resolve' && Number.isInteger(req.reviewAnchor)))) {
      return { code: 'stale' };
    }
    const index = indexWorkerBlocks(blocks);
    const code = readOnlyRangeCode(index, req);
    if (code) return { code };
    if (req.action === 'resolve' && Number.isInteger(req.reviewAnchor)) {
      return planReviewAction(api, block.text, itemsByBlock(index).get(req.blockId) ?? [], req);
    }
    return { code: 'range', req };
  }
  if (req.action === SOURCE_LINES_ACTION || req.action === 'command-owner') {
    if (req.action === SOURCE_LINES_ACTION && !sourceLineIds(req.blockIds)?.size) return null;
    if (typeof req.hash !== 'string' || await snapshotDigest(blocks) !== req.hash) return null;
    return { code: req.action, req };
  }
  if (req.action === 'bulk-accept') {
    if (typeof req.hash !== 'string' || await snapshotDigest(blocks) !== req.hash) return { code: 'stale' };
    if (req.decision !== undefined && !['accept', 'reject'].includes(req.decision)) return { code: 'unsupported' };
    return { code: 'bulk', req };
  }
  if (req.action === 'cursor-op') {
    // Cursor accept/reject/strip: locate the unit under the caret now, plan a
    // range replace, and execute it via applyRangeReplace.
    try {
      const selection = await api.editor.getSelection();
      const point = selection?.focus ?? selection?.anchor;
      if (!point) return { code: 'caret' };
      const block = blocks.find(b => b.id === point.blockId);
      if (typeof block?.text !== 'string') return { code: 'excluded' };
      const index = indexWorkerBlocks(blocks);
      const code = readOnlyRangeCode(index, { blockId: block.id, start: point.offset, end: point.offset + 1 });
      if (code) return { code };
      const items = itemsByBlock(index).get(block.id) ?? [];
      const mode = startupSettings(api).resolutionMode;
      const planned = planCursorOp(block.text, { items }, point.offset, req.op, mode);
      if (planned.code !== 'range') return { code: planned.code };
      return { code: 'range', req: { ...planned.req, action: 'resolve', op: req.op,
        cursorOffset: point.offset, mode, hash: await digest(planned.req.expected) } };
    } catch { return { code: 'stale' }; }
  }
  if (!actions.includes(req.action)) return { code: 'failed' };
  try {
    const info = await api.document.info();
    const target = captureSelection(blocks, await api.editor.getSelection(), req.action);
    return { target, req, path: info?.path, name: info?.name };
  }
  catch (e) { return { code: e instanceof EditError ? e.message : 'stale' }; }
}

/**
 * Apply a precomputed range replacement after re-checking that the current
 * block source still matches `expected` and equals `after` once replaced.
 * Kept host-injectable for testing.
 */
export async function applyRangeReplace(api, req, live = async () => true, interact) {
  const findBlock = blocks => {
    if (req.first !== undefined && blocks[0]?.id !== req.first) return undefined;
    const matches = blocks.filter(block => block.id === req.blockId);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const blocks = await api.document.getBlocks();
  const block = findBlock(blocks);
  if (typeof block?.text !== 'string' || block.text.slice(req.start, req.end) !== req.expected) return 'stale';
  let replacement = req.text;
  let messageRange;
  if (req.action === 'thread-replace' || req.action === 'resolve') {
    const index = indexWorkerBlocks(blocks);
    const byBlock = itemsByBlock(index);
    const code = readOnlyRangeCode(index, req);
    if (code) return code;
    if (req.action === 'resolve' && req.mode && req.op !== 'strip' &&
        req.mode !== startupSettings(api).resolutionMode) return 'stale';
    if (req.action === 'resolve' && Number.isInteger(req.reviewAnchor)) {
      const fresh = planReviewAction(api, block.text, byBlock.get(block.id) ?? [], req);
      if (fresh.code !== 'range' || fresh.req.text !== req.text) return 'stale';
      messageRange = fresh.req.messageRange;
    }
    if (req.action === 'resolve' && Number.isInteger(req.cursorOffset)) {
      const items = byBlock.get(block.id) ?? [];
      const fresh = planCursorOp(block.text, { items }, req.cursorOffset, req.op, req.mode);
      if (fresh.code === 'orphan' || fresh.code === 'already-handled') return fresh.code;
      if (fresh.code !== 'range' || fresh.req.start !== req.start || fresh.req.end !== req.end ||
          fresh.req.text !== req.text) return 'stale';
    }
    if (req.action === 'thread-replace' && (byBlock.get(req.blockId) ?? []).some(item =>
      item.comments.some(comment => comment.reviewWrapped && comment.range.start < req.end && comment.range.end > req.start))) {
      return 'already-handled';
    }
    const items = byBlock.get(req.blockId) ?? [];
    if (isCommentEdit(req)) {
      const planned = commentEditReplacement(blocks, block, items, req);
      if (planned.code) return planned.code;
      replacement = planned.text;
    }
    if (req.action === 'thread-replace' && req.replyBody !== undefined) {
      if (typeof req.replyBody !== 'string') return 'unsupported';
      const body = req.replyBody.replace(/\r\n?/gu, '\n').trimStart();
      if (!body.trim()) return 'empty';
      const { replyCategory } = req;
      if (replyCategory !== undefined && (!SELECTABLE_TYPE_TAGS.includes(replyCategory) ||
          !Number.isSafeInteger(req.replyTarget))) return 'metadata';
      const thread = items.flatMap(item => item.threads).find(({ first, replies }) =>
        first.range.start === req.start && (replies.at(-1) ?? first).range.end === req.end);
      if (!thread) return 'stale';
      const settings = loadSettings(api.settings?.get?.());
      let id = thread.first.rcId;
      let reference;
      try {
        id ??= newThreadId(new Set(index.items.flatMap(item => item.comments.map(comment => comment.rcId))));
        if (req.replyTarget !== undefined) {
          const messages = [thread.first, ...thread.replies];
          const targetIndex = messages.findIndex(message => message.range.start === req.replyTarget);
          if (targetIndex < 0) return 'stale';
          const existing = messages[targetIndex].messageId;
          if (existing && messages.filter(message => message.messageId === existing).length !== 1) return 'stale';
          const used = new Set(messages.flatMap(message => [message.messageId, message.replyTo]));
          reference = { targetIndex, targetId: existing ?? newMessageId(used), messageId: newMessageId(used), replyCategory };
        }
      } catch (error) {
        if (error.message === 'id-unavailable') return 'id-unavailable';
        throw error;
      }
      const inTable = isTableBlock(block.type);
      replacement = buildThreadMarkupWithReply(req.expected, settings.commentAuthor, body,
        { id, commentTime: settings.commentTime, commentDateTimeFormat: settings.commentDateTimeFormat, reference, inTable });
      if (!validateThreadAppend(req.expected, replacement, body, reference, { inTable }).ok) return 'syntax';
      const text = block.text.slice(0, req.start) + replacement + block.text.slice(req.end);
      const fresh = indexWorkerBlocks(blocks.map(entry => entry === block ? { ...block, text } : entry));
      const updated = (itemsByBlock(fresh).get(block.id) ?? []).filter(item => !isReadOnlyCommentItem(item))
        .flatMap(item => item.threads).find(({ first }) => first.range.start === req.start);
      const appended = updated?.replies.at(-1);
      if (updated?.replies.length !== thread.replies.length + 1 ||
          appended?.range.end !== req.start + replacement.length || appended.body !== body ||
          appended.messageId !== reference?.messageId || appended.replyTo !== reference?.targetId ||
          appended.replyCategory !== replyCategory) return 'syntax';
    }
  }
  if (typeof replacement !== 'string' || (req.viaView && !interact)) return 'unsupported';
  const plan = planSingleEdit({ source: block.text, start: req.start, end: req.end, expected: req.expected, replacement });
  if (!plan.ok) return plan.code;
  if (!await live()) return 'stale';
  const latest = findBlock(await api.document.getBlocks());
  if (latest?.text !== block.text || latest?.type !== block.type) return 'stale';
  if (plan.text === plan.expected) return 'unchanged';
  let { start, end } = messageRange ?? req;
  let text = messageRange ? '' : plan.text;
  if (!messageRange && req.viaView) {
    // Bound the change by whole code points. Inserting a type prefix should
    // leave the existing comment and its closing delimiter in the editor.
    const before = [...plan.expected];
    const after = [...text];
    let first = 0;
    while (first < before.length && first < after.length && before[first] === after[first]) {
      start += before[first++].length;
    }
    let last = 0;
    while (last < before.length - first && last < after.length - first && before.at(-1 - last) === after.at(-1 - last)) {
      end -= before.at(-1 - last++).length;
    }
    text = after.slice(first, after.length - last).join('');
  }
  const range = {
    anchor: { blockId: req.blockId, offset: start },
    focus: { blockId: req.blockId, offset: end },
  };
  try {
    if (req.viaView && interact) {
      const target = { block: { blockId: block.id, source: block.text }, start, end };
      if (await interact('select', 'selected', target) !== true || !await live()) return 'stale';
      const selected = await api.editor.getSelection();
      if (!samePosition(selected?.anchor, range.anchor) || !samePosition(selected?.focus, range.focus) ||
          selected.markdown !== block.text.slice(start, end)) return 'stale';
      const current = findBlock(await api.document.getBlocks());
      if (current?.text !== block.text || current?.type !== block.type || !await live()) return 'stale';
      if (await interact('replace', 'applied', target, text) !== true) return 'write-unverified';
    } else {
      if (typeof api.editor?.replaceRange !== 'function') return 'unsupported';
      await api.editor.replaceRange(range, text);
    }
  } catch (error) {
    return /\bread[ -]?only\b/iu.test(error?.message) ? 'read-only' : 'write-unverified';
  }
  for (const delay of [0, 60, 180]) {
    if (delay) await pause(delay);
    if (!await live()) return 'write-unverified';
    const reread = (await api.document.getBlocks()).find(b => b.id === req.blockId);
    if (verifySingleEdit(block.text, plan, reread?.text)) return 'done';
    if (reread?.text !== block.text) return 'write-unverified';
  }
  return 'write-not-observed';
}

export async function readSourceLines(api, req, live) {
  if (typeof api.editor?.getMarkdown !== 'function') return { code: 'unsupported' };
  const ids = sourceLineIds(req.blockIds);
  if (!ids?.size || !await live()) return { code: 'stale' };
  const blocks = normalizeBlocks(await api.document.getBlocks());
  if (blocks[0]?.blockId !== req.first || await sourceSnapshotDigest(blocks) !== req.hash || !await live()) {
    return { code: 'stale' };
  }
  const markdown = await api.editor.getMarkdown();
  if (typeof markdown !== 'string') return { code: 'unsupported' };
  const lines = mapSourceLines(markdown, blocks, ids);
  // Blank lines can change while the normalized block digest stays the same.
  if (!await live() || await snapshotDigest(await api.document.getBlocks()) !== req.hash ||
      await api.editor.getMarkdown() !== markdown || !await live()) return { code: 'stale' };
  return { code: SOURCE_LINES_ACTION, lines };
}

async function focusBulkEditor(api, interact) {
  // Typora beta2 can release the shared editor's write access while its sidebar has focus.
  // Reveal a position in the same document before the single transactional write.
  const selection = await api.editor.getSelection?.();
  const blocks = await api.document.getBlocks();
  const focus = selection?.focus;
  const focused = blocks.find(block => block.id === focus?.blockId && typeof block.text === 'string');
  const block = focused ?? blocks.find(block => typeof block.text === 'string');
  if (!block) return false;
  const valid = offset => Number.isSafeInteger(offset) && offset >= 0 && offset <= block.text.length;
  const end = focused && valid(focus.offset) ? focus.offset : 0;
  const anchor = selection?.anchor;
  const start = focused && anchor?.blockId === block.id && valid(anchor.offset) ? anchor.offset : end;
  const selected = await interact('select', 'selected', {
    block: { blockId: block.id, source: block.text }, start: Math.min(start, end), end: Math.max(start, end),
  });
  if (selected !== true) return false;
  // reveal acknowledges the caret before the host finishes handing off editor focus.
  await pause(250);
  return true;
}

export async function perform(api, captured, live, requestInput, capabilities = CAPABILITIES, interact) {
  if (captured.code) {
    if (captured.code === 'range') {
      if (!await live()) return 'stale';
      return applyRangeReplace(api, captured.req, live, interact);
    }
    if (captured.code === 'bulk') {
      if (!await live()) return 'stale';
      if (!gateOpen('bulk-accept', capabilities)) return 'unsupported';
      if (typeof api.editor?.getMarkdown !== 'function' || typeof api.editor?.replaceDocument !== 'function') {
        return 'unsupported';
      }
      try {
        const snapshotId = BULK_SNAPSHOT_PREFIX + crypto.randomUUID();
        const current = async () => typeof captured.req.hash === 'string' &&
          await snapshotDigest(await api.document.getBlocks()) === captured.req.hash && await live();
        if (!await current()) return 'stale';
        if (captured.req.focusEditor === true && interact) {
          const focused = await focusBulkEditor(api, interact);
          if (!await current()) return 'stale';
          if (!focused) return 'bulk-read-only';
        }
        const verifyView = captured.req.verifyDocument === true && interact
          ? hash => interact(BULK_VERIFY_PHASE, 'verified', { hash }) : undefined;
        const result = await bulkAcceptFlow(api, snapshotId, current, live, captured.req.decision, verifyView);
        return result.cleanupPending ? `${result.code}-cleanup-pending` : result.code;
      } catch (error) {
        return error instanceof ResolutionError ? 'syntax' : 'failed';
      }
    }
    if (!['block', 'caret-located', 'caret-mismatch'].includes(captured.code)) return captured.code;
    return (await inspect(api, captured.req, capabilities))?.code ?? 'stale';
  }
  const { target, req } = captured;
  const { action } = req;
  let input;
  if (!await live()) return 'stale';
  if (action === 'substitution' || action === 'comment') {
    input = await requestInput(action, target);
    if (input == null) return 'cancel';
  }
  if (!await live()) return 'stale';
  const checked = await inspect(api, req, capabilities);
  const currentTarget = checked?.target;
  if (!currentTarget || checked.path !== captured.path || checked.name !== captured.name ||
      currentTarget.block.source !== target.block.source || currentTarget.block.kind !== target.block.kind ||
      !samePosition(currentTarget.range.anchor, target.range.anchor) || !samePosition(currentTarget.range.focus, target.range.focus)) return 'stale';
  const settings = writeSettings(startupSettings(api));
  if (action === 'comment' && input && typeof input === 'object') {
    const { body, type } = input;
    if (typeof body !== 'string' || typeof type !== 'string' ||
        (!SELECTABLE_TYPE_TAGS.includes(type) && type !== settings.commentType)) return 'metadata';
    settings.commentType = type;
    input = body;
  }
  if (input !== undefined && typeof input !== 'string') return 'unsupported';
  const { markup } = makeEdit(currentTarget, action, input, settings);
  const { start, end, block } = target;
  const expected = block.source.slice(start, end);
  return applyRangeReplace(api, { ...req, blockId: block.blockId, start, end, expected, text: markup }, live, interact);
}

export async function activate({ subscriptions }) {
  const settings = startupSettings(typora);
  const editor = typora.editor;
  const canWrite = settings.experimentalWriteEnabled && typeof typora.document?.getBlocks === 'function' &&
    typeof editor?.getSelection === 'function' && typeof editor?.replaceRange === 'function';
  const activeCapabilities = canWrite
    ? { ...CAPABILITIES, 'G-WRITE': 'available',
      ...(typeof editor.getMarkdown === 'function' && typeof editor.replaceDocument === 'function'
        ? { 'G-BULK': 'available' } : {}) }
    : CAPABILITIES;
  const port = await typora.runtime.connect();
  const captures = new Map();
  const pendingCommands = new Map();
  let connected = true;
  const disconnect = port.onDisconnect?.(() => { connected = false; });
  if (disconnect) subscriptions.push(disconnect);
  let publishingCommand = Promise.resolve();
  let editing = false;
  let registered;
  const ready = new Promise(resolve => { registered = resolve; });
  subscriptions.push(port, port.onMessage(async ({ type, key, req }) => {
    if (type === 'ready') { registered(); return; }
    if (type === 'inspect') {
      for (const [id, value] of captures) if (value.expires < Date.now()) captures.delete(id);
      try {
        const captured = await inspect(typora, req, activeCapabilities);
        if (captured) captures.set(key, { captured, expires: req.expires });
        await port.postMessage({ type: 'vote', key, match: !!captured });
      } catch {
        // Failure to inspect isn't evidence that this window does not match.
      }
      return;
    }
    if (type !== 'perform') return;
    const pending = captures.get(key);
    captures.delete(key);
    let code = !pending || pending.expires <= Date.now() ? 'stale' : 'busy';
    const live = async () => {
      const request = await typora.storage.get(key);
      return connected && request?.phase === 'running' && request.expires > Date.now();
    };
    if (!editing && code === 'busy' && pending.captured.code === SOURCE_LINES_ACTION) {
      let result;
      try {
        result = await readSourceLines(typora, pending.captured.req, async () => await live() && !editing);
      } catch {
        result = { code: 'failed' };
      }
      await port.postMessage({ type: 'complete', key, ...result });
      return;
    }
    if (!editing && code === 'busy') {
      editing = true;
      try {
        const interact = async (type, field, target, opening) => {
          if (type === BULK_VERIFY_PHASE) {
            await port.postMessage({ type, key, hash: target?.hash });
          } else {
            await port.postMessage({ type, key, range: {
              blockId: target.block.blockId, start: target.start, end: target.end,
            }, hash: await digest(target.block.source), opening });
          }
          for (;;) {
            const state = await typora.storage.get(key);
            if (!state || state.expires <= Date.now()) throw new EditError('stale');
            if (state.phase === 'running' && Object.hasOwn(state, field)) {
              // Keep entered text in shared storage only until this worker reads it.
              await typora.storage.set(key, { phase: 'running', expires: state.expires });
              return state[field];
            }
            if (!['running', type].includes(state.phase)) throw new EditError('stale');
            await pause(120);
          }
        };
        if (pending.captured.code === 'command-owner') {
          const { req } = pending.captured;
          const command = pendingCommands.get(req.token);
          code = 'stale';
          if (command && command.token === req.token && command.expires > Date.now() && command.hash === req.hash &&
              await inspect(typora, req) && await live() && command.expires > Date.now()) {
            pendingCommands.delete(req.token);
            code = 'command-ready';
          }
        } else {
          code = await perform(typora, pending.captured, live,
            (_, target) => interact('input', 'input', target), activeCapabilities, interact);
        }
      } catch (e) {
        code = e instanceof EditError ? e.message : 'failed';
      }
      finally { editing = false; }
    }
    await port.postMessage({ type: 'complete', key, code });
  }));
  await port.postMessage({ type: 'hello' });
  // Publish the capability snapshot so the page can keep gated controls
  // disabled until a gate is actually proven on this build.
  try {
    await typora.storage.set(CAPABILITY_KEY, capabilityRecord(activeCapabilities));
  } catch { /* storage unavailable: page falls back to disabled controls */ }
  // Register the approved commands. Capabilities default to unknown (none of
  // the gated write/bulk/clipboard commands open) until the T001 host probes
  // record availability per build. Refresh is available without a capability gate.
  const notify = async code => { try { await typora.ui?.toast?.(commandToast[code] ?? code); } catch { /* toast is best effort */ } };
  const pushAction = async (action, snapshot, now) => {
    try {
      const blocks = await snapshot;
      if (blocks?.[0]?.id == null) return;
      const record = commandActionRecord(action, { first: blocks[0].id, hash: await snapshotDigest(blocks), now });
      if (record.expires <= Date.now()) return;
      for (const [token, pending] of pendingCommands) {
        if (pending.expires <= Date.now()) pendingCommands.delete(token);
      }
      pendingCommands.set(record.token, record);
      try { await port.postMessage({ type: 'command', record }); }
      catch { pendingCommands.delete(record.token); return; }
    } catch { /* storage unavailable: no-op */ }
    await notify(action);
  };
  // Every approved command (whose gate is open) forwards its id to the page,
  // which dispatches the SAME handler the panel button uses (commandPanelAction).
  // Commands the page cannot perform (no verified host API) report clearly
  // instead of posting an action record that would silently no-op.
  const handlers = {};
  for (const command of COMMAND_CATALOG) {
    handlers[command.id] = () => {
      if (!isPageDispatchable(command.id)) {
        return notify('unsupported-command');
      }
      const now = Date.now();
      const snapshot = (async () => typora.document.getBlocks())().catch(() => null);
      publishingCommand = publishingCommand.then(() => pushAction(command.id, snapshot, now));
      return publishingCommand;
    };
  }
  try {
    const registeredIds = registerApprovedCommands(
      activeCapabilities,
      (id, handler) => subscriptions.push(typora.commands.register(id, handler)),
      handlers,
    );
    view_log_registered(registeredIds);
  } catch (error) {
    // A forbidden registration would be a programming defect; do not throw away
    // the whole extension — log without content and continue without commands.
    void error;
  }
  let timeout;
  try {
    await Promise.race([ready, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Review window registration timed out')), 5000);
    })]);
  } finally { clearTimeout(timeout); }
}
