// Pure single-item and bulk write planning, plus transaction validation.
//
// This module is deliberately host-free: it computes edits, validates them and
// models the bulk snapshot lifecycle, but never calls Typora. The main Worker
// (main.js) is the only place that performs real writes, and only after the
// G-WRITE / G-BULK gates pass. See contracts/writeback-transaction.md.

import { applyEdits, isRevisionKind, validateEdits, resolveTokenEdit, ResolutionError } from './resolution.js';
import { isReadOnlyCommentItem, tokensFromItems } from './tokens.js';

/**
 * Normalize line endings for full-document comparison. Only CRLF/LF and a
 * single trailing newline may differ (contracts/writeback-transaction.md).
 */
export function normalizeDocument(text) {
  return String(text ?? '').replace(/\r\n/gu, '\n').replace(/\n?$/u, '\n');
}

export function sameMarkdown(actual, intended) {
  return normalizeDocument(actual) === normalizeDocument(intended);
}

/**
 * Validate one single-item replacement plan. `target` is
 * { block, start, end, text } from captureSelection; `expected` is the exact
 * source slice that must still be present.
 */
export function planSingleEdit({ source, start, end, expected, replacement }) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) {
    return { ok: false, code: 'stale' };
  }
  if (source.slice(start, end) !== expected) return { ok: false, code: 'stale' };
  const after = source.slice(0, start) + replacement + source.slice(end);
  return { ok: true, from: start, to: end, expected, text: replacement, after };
}

/** Verify a single edit by re-reading the target slice after the write. */
export function verifySingleEdit(before, plan, afterSource) {
  if (!plan?.ok) return false;
  const expectedAfter = before.slice(0, plan.from) + plan.text + before.slice(plan.to);
  return afterSource === expectedAfter;
}

/**
 * Build a bulk accept plan from a list of single-line tokens (as produced by
 * review-index + resolution). Returns the intended full document and the exact
 * edit list; throws ResolutionError if any range is invalid or overlapping.
 */
export function planBulkAccept(source, tokens, mode = 'modify', decision = 'accept') {
  const edits = tokens.filter(token => isRevisionKind(token.type) && !token.handled && !token.reviewWrapped)
    .map(token => resolveTokenEdit(token, decision, mode))
    .filter(edit => edit.text !== edit.expected);
  validateEdits(source, edits);
  const intended = applyEdits(source, edits);
  return { original: source, intended, edits, count: edits.length };
}

/** Empty plan (nothing to accept) is valid and must not trigger a write. */
export function planIsNoop(plan) {
  return !plan || plan.original === plan.intended;
}

/**
 * In-memory transaction snapshot record. Key/expiry/persistence are handled by
 * the host; this validates the payload shape and lifecycle transitions.
 */
export function createSnapshotRecord({ snapshotId, documentRef, original, intended, createdAt = new Date().toISOString() }) {
  if (!snapshotId || !documentRef) throw new Error('snapshot requires id and documentRef');
  return { protocol: 1, snapshotId, documentRef, createdAt, original, intended, status: 'prepared', lastErrorCode: null };
}

/** Validate a snapshot read back from storage before trusting it. */
export function validateSnapshot(record, expected) {
  if (!record || typeof record !== 'object') return { ok: false, reason: 'missing' };
  for (const field of ['protocol', 'snapshotId', 'documentRef', 'createdAt', 'original', 'intended', 'status', 'lastErrorCode']) {
    if (!Object.hasOwn(record, field) || record[field] !== expected[field]) {
      return { ok: false, reason: field === 'documentRef' ? 'identity' : field };
    }
  }
  return { ok: true };
}

/** Decide the post-write outcome from the re-read full document. */
export function classifyBulkResult(record, actual, { documentRef }) {
  if (documentRef !== record.documentRef) return 'recovery-required'; // switched documents
  if (sameMarkdown(actual, record.intended)) return 'committed';
  if (sameMarkdown(actual, record.original)) return 'failed';
  return 'rolling-back';
}

export const BULK_SNAPSHOT_PREFIX = 'criticmarkup-bulk-';
export const BULK_SNAPSHOT_LIMIT = 5;
export const BULK_RECOVERY_KEY = 'criticmarkup-recovery-summary';
export const isBulkSnapshotId = key => typeof key === 'string' && /^criticmarkup-bulk-[a-z\d-]+$/iu.test(key);

/** Whether a verified terminal snapshot can be retried by the Broker. */
export function snapshotCleanupAllowed(status) {
  return status === 'committed' || status === 'restored' || status === 'aborted';
}

async function removeVerifiedSnapshot(storage, key) {
  await storage.remove(key);
  if (await storage.get(key) != null) throw new Error('Snapshot removal was not confirmed');
}

function validStoredSnapshot(record, key) {
  return record?.protocol === 1 && record.snapshotId === key &&
    typeof record.documentRef === 'string' && !!record.documentRef.trim() &&
    typeof record.original === 'string' && typeof record.intended === 'string' &&
    typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt));
}

const recoveryStatuses = new Set(['prepared', 'writing', 'rolling-back', 'recovery-required', 'retained']);

export async function manageBulkSnapshot(storage, { snapshotId, createdAt, decision }, current) {
  if (!isBulkSnapshotId(snapshotId) || !['retain', 'remove'].includes(decision)) return 'stale';
  const record = await storage.get(snapshotId);
  if (!validStoredSnapshot(record, snapshotId) || record.createdAt !== createdAt ||
      !recoveryStatuses.has(record.status) || !await current()) return 'stale';
  if (decision === 'remove') {
    await removeVerifiedSnapshot(storage, snapshotId);
    return 'snapshot-removed';
  }
  if (record.status !== 'retained') {
    const retained = { ...record, status: 'retained' };
    await storage.set(snapshotId, retained);
    if (!validateSnapshot(await storage.get(snapshotId), retained).ok) return 'snapshot-failed';
  }
  return 'snapshot-retained';
}

export async function scanBulkSnapshots(storage, keys) {
  const recovery = [];
  let cleanupPending = 0;
  for (const key of keys) {
    if (!isBulkSnapshotId(key)) continue;
    const record = await storage.get(key);
    if (!validStoredSnapshot(record, key)) continue;
    if (snapshotCleanupAllowed(record.status)) {
      try { await removeVerifiedSnapshot(storage, key); }
      catch { cleanupPending += 1; }
    } else if (recoveryStatuses.has(record.status)) {
      const entry = { snapshotId: key, createdAt: record.createdAt };
      if (record.status === 'retained') entry.retained = true;
      recovery.push(entry);
    }
  }
  recovery.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { recovery, cleanupPending };
}

/**
 * Find the single review unit under a caret offset in one block's source and
 * compute the range-replace request for the requested cursor operation.
 * Pure: consumes an index (from review-index) and returns a request or a code.
 *
 * op: 'accept' | 'reject' | 'strip'
 */
export function planCursorOp(source, index, offset, op, mode = 'modify') {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length) return { code: 'caret' };
  const containsCaret = range => range.start <= offset && offset < range.end;
  const item = index.items.find(entry => containsCaret(entry.outerRange ?? entry.anchor.range) ||
    entry.comments.some(comment => containsCaret(comment.outerRange ?? comment.range)));
  if (!item) return { code: 'caret' };
  if (isReadOnlyCommentItem(item)) return { code: item.threadInvalid ? 'invalid-thread' : 'unsupported' };
  const r = item.anchor.range;
  const raw = source.slice(r.start, r.end);
  if (op === 'accept' || op === 'reject') {
    if (!isRevisionKind(item.kind)) return { code: 'unsupported' };
    if (item.reviewWrapped) return { code: 'already-handled' };
    const [token] = tokensFromItems(source, [item]);
    if (!token) return { code: 'unsupported' };
    const edit = resolveTokenEdit(token, op, mode);
    if (edit.text === edit.expected) return { code: 'done' };
    return { code: 'range', req: { blockId: r.blockId, start: edit.from, end: edit.to, expected: edit.expected, text: edit.text } };
  }
  if (op === 'strip') {
    // The anchor and each comment message are independent source units.
    if (item.kind === 'comment') {
      const target = item.comments.find(comment => containsCaret(comment.range));
      if (target) {
        const thread = (item.threads ?? []).find(t => t.first === target);
        if (thread?.replies.length > 0) return { code: 'orphan' };
        if (target.outerRange) return { code: 'already-handled' };
        const { blockId, start, end } = target.range;
        return { code: 'range', req: { blockId, start, end, expected: source.slice(start, end), text: '' } };
      }
      if (!raw.startsWith('{==') || typeof item.anchorText !== 'string') return { code: 'caret' };
    }
    // Strip also removes an outer `~~` wrapper when the item is handled.
    const from = item.outerRange?.start ?? r.start;
    const to = item.outerRange?.end ?? r.end;
    const expected = source.slice(from, to);
    let edit;
    if (item.kind === 'addition') edit = { from, to, expected, text: item.newText };
    else if (item.kind === 'deletion') edit = { from, to, expected, text: '' };
    else if (item.kind === 'substitution') edit = { from, to, expected, text: item.newText };
    else if (item.kind === 'highlight' || item.kind === 'comment') edit = { from, to, expected, text: item.anchorText };
    else return { code: 'unsupported' };
    return { code: 'range', req: { blockId: r.blockId, start: edit.from, end: edit.to, expected: edit.expected, text: edit.text } };
  }
  return { code: 'unsupported' };
}

/**
 * Orchestrate a bulk-accept transaction with injected ports. Pure of Typora:
 * all I/O goes through { storage, editor, document } so it can be tested with
 * stubs and audited for the exact order of operations (contracts/
 * writeback-transaction.md):
 *
 *   plan -> save snapshot -> read back -> verify identity/original ->
 *   editor.replaceDocument(intended) -> read full text -> classify ->
 *   commit (cleanup) | rollback (restore original) | recovery-required.
 *
 * Returns { status, code } where status ∈ committed|failed|recovery-required.
 */
export async function runBulkTransaction(ports, plan, {
  snapshotId, documentRef, current, live = () => true, now = () => Date.now(), allowRollback = true,
}) {
  const { storage, editor, document } = ports;
  // Host capability guard: the transaction needs full-text read and write.
  if (!storage?.set || !storage?.get || !storage?.remove || !editor?.replaceDocument ||
      typeof document?.read !== 'function' || typeof document?.identity !== 'function') {
    return { status: 'failed', code: 'unsupported' };
  }
  if (planIsNoop(plan)) {
    if (current && !await current()) return { status: 'failed', code: 'stale' };
    return { status: 'committed', code: 'done', noop: true };
  }

  if (!documentRef) return { status: 'failed', code: 'unsupported' };
  const record = createSnapshotRecord({
    snapshotId, documentRef, original: plan.original, intended: plan.intended,
    createdAt: new Date(now()).toISOString(),
  });
  try {
    await storage.set(snapshotId, { ...record });
    if (!validateSnapshot(await storage.get(snapshotId), record).ok) throw new Error('Invalid prepared snapshot');
    record.status = 'writing';
    await storage.set(snapshotId, { ...record });
    if (!validateSnapshot(await storage.get(snapshotId), record).ok) throw new Error('Invalid writing snapshot');
  } catch {
    await storage.remove(snapshotId).catch(() => {});
    return { status: 'failed', code: 'backup' };
  }

  async function finishVerified(status, result) {
    const terminal = { ...record, status, lastErrorCode: result.code === 'done' ? null : result.code };
    try { await storage.set(snapshotId, terminal); }
    catch { /* still attempt removal after a verified document outcome */ }
    try {
      await removeVerifiedSnapshot(storage, snapshotId);
      return result;
    } catch {
      return { ...result, cleanupPending: true, snapshotId };
    }
  }

  // Recheck after the final storage write, which can yield to edits or a switch.
  let safeToWrite;
  try {
    const currentText = await document.read();
    safeToWrite = typeof currentText === 'string' && sameMarkdown(currentText, plan.original) &&
      await document.identity(currentText) === documentRef && (!current || await current());
  } catch { /* no write without a confirmed original and identity */ }
  if (!safeToWrite) {
    return finishVerified('aborted', { status: 'failed', code: 'stale' });
  }
  let unchangedCode = 'failed';
  try {
    await editor.replaceDocument(plan.intended);
  } catch (error) {
    if (error?.message === 'The document is read-only.') unchangedCode = 'bulk-read-only';
    // Classify against the re-read Markdown even when the host throws.
  }

  async function requireRecovery() {
    record.status = 'recovery-required';
    record.lastErrorCode = 'recovery';
    await storage.set(snapshotId, record).catch(() => {});
    return { status: 'recovery-required', code: 'recovery', snapshotId };
  }

  try {
    const actual = await document.read();
    if (typeof actual !== 'string') return requireRecovery();
    const outcome = classifyBulkResult(record, actual, { documentRef: await document.identity(actual) });
    if (outcome === 'recovery-required' || !await live()) return requireRecovery();
    if (outcome === 'committed' || outcome === 'failed') {
      return outcome === 'committed'
        ? finishVerified('committed', { status: 'committed', code: 'done' })
        : finishVerified('restored', { status: 'failed', code: unchangedCode });
    }

    if (!allowRollback) return requireRecovery();
    record.status = 'rolling-back';
    await storage.set(snapshotId, record);
    // The editor can change while the rollback state is being persisted.
    const beforeRollback = await document.read();
    if (typeof beforeRollback !== 'string' || !sameMarkdown(beforeRollback, actual) ||
        await document.identity() !== documentRef || !await live()) return requireRecovery();
    try {
      await editor.replaceDocument(plan.original);
    } catch { /* verify the result even if the API threw */ }
    const recovered = await document.read();
    if (typeof recovered === 'string' && sameMarkdown(recovered, plan.original) &&
        await document.identity() === documentRef && await live()) {
      return finishVerified('restored', { status: 'failed', code: 'verify' });
    }
  } catch { /* an unverifiable result requires manual recovery */ }
  return requireRecovery();
}
