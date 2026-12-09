import { SOURCE_LINES_ACTION, verifiedLineMap } from './source-lines.js';

// Existing source text stays in the page snapshot and editor worker. The mailbox
// carries block IDs, source hashes, status, verified line numbers and submitted text.
export const prefix = 'review-op-';
export const BULK_RECOVERY_ACTION = 'bulk-recovery';
export const BULK_VERIFY_PHASE = 'verify-bulk-document';
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function panelRequest(view, first, operation, current, interact, beforeConfirm = current) {
  return exchange(view, first, operation, current, interact, beforeConfirm, state => state.code);
}

// Same normalized block payload as snapshotDigest in the worker.
export const sourceSnapshotDigest = blocks => digest(JSON.stringify(blocks));

export async function requestSourceLines(view, snapshot, current, blockIds) {
  try {
    if (!view?.storage || !view.postMessage || !current() || !snapshot?.blocks?.length ||
        snapshot.blocks.some(block => block.missingSource)) return new Map();
    const requested = blockIds == null ? null : new Set(blockIds);
    const ids = new Set(snapshot.blocks.map(block => block.blockId).filter(id => !requested || requested.has(id)));
    if (!ids.size) return new Map();
    const first = snapshot.blocks[0].blockId;
    const hash = await sourceSnapshotDigest(snapshot.blocks);
    if (!current()) return new Map();
    const result = await exchange(view, first, { action: SOURCE_LINES_ACTION, hash, blockIds: [...ids] },
      current, undefined, current, state => state.code === SOURCE_LINES_ACTION
        ? verifiedLineMap(state.lines, ids) : null);
    return current() && result instanceof Map ? result : new Map();
  } catch {
    return new Map();
  }
}

async function exchange(view, first, operation, current, interact, beforeConfirm, result) {
  const recovery = operation.action === BULK_RECOVERY_ACTION;
  if (!view?.storage || (!recovery && (first == null || !view.postMessage))) return 'window';
  const key = prefix + crypto.randomUUID();
  try {
    // In beta1 this starts the main worker of the window that owns this page.
    if (!recovery) await view.postMessage({ type: 'review-wake' });
    if (!current() || !beforeConfirm()) return 'stale';
    const request = { first, ...operation, phase: 'request', expires: Date.now() + 12000 };
    await view.storage.set(key, request);
    while (current()) {
      const state = await view.storage.get(key);
      if (!current()) return 'stale';
      if (!state || state.expires <= Date.now()) return 'window';
      if (state.phase === 'result') return result(state);
      // The page may have switched documents while the windows were voting.
      if (state.phase === 'offer') {
        if (!current() || !beforeConfirm()) return 'stale';
        await view.storage.set(key, { ...state, phase: 'confirmed' });
      }
      if (['input', 'select', 'replace', BULK_VERIFY_PHASE].includes(state.phase) && interact) {
        const { stillValid, ...reply } = await interact(state);
        const latest = await view.storage.get(key);
        if (!current() || state.expires <= Date.now() || latest?.phase !== state.phase || latest.expires !== state.expires) return 'stale';
        if (stillValid && reply.input !== null && !stillValid()) return 'stale';
        await view.storage.set(key, { phase: 'running', ...reply, expires: state.expires });
      }
      await pause(state.phase === 'running' ? 180 : 80);
    }
    return 'stale';
  } catch {
    return 'window';
  } finally {
    await view.storage.remove(key).catch(() => {});
  }
}
