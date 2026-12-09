// Command catalog, capability gating and clipboard payload preparation.
// Pure module: no Typora calls. The main Worker registers only commands whose
// gate is satisfied; clipboard capability is decided by the host adapter.

// Functional commands and their capability requirements.
export const COMMAND_CATALOG = [
  { id: 'mark-addition', gate: 'G-WRITE' },
  { id: 'mark-deletion', gate: 'G-WRITE' },
  { id: 'mark-highlight', gate: 'G-WRITE' },
  { id: 'mark-substitution', gate: 'G-WRITE' },
  { id: 'comment-selection', gate: 'G-WRITE' },
  { id: 'strip-at-cursor', gate: 'G-WRITE' },
  { id: 'accept-change-at-cursor', gate: 'G-WRITE' },
  { id: 'reject-change-at-cursor', gate: 'G-WRITE' },
  { id: 'accept-all-changes', gate: 'G-BULK' },
  { id: 'copy-clean-text', gate: 'G-CLIP' },
  { id: 'toggle-review-panel', gate: 'G-FIELD' },
  { id: 'refresh-review-panel', gate: 'none' },
];

// Commands that must never be registered under any gate.
export const FORBIDDEN_COMMANDS = ['reject-all-changes', 'render-visible', 'render-recovery'];

/** Command ids whose capability requirements are satisfied. */
export function enabledCommands(capabilities = {}) {
  return COMMAND_CATALOG.filter(({ id }) => commandPermitted(id, capabilities)).map(({ id }) => id);
}

// ---- Capability gates ----
//
// Gates stay closed by default. Only explicit probe evidence may open one;
// absent/unknown/blocked values are normalized to 'unknown' so no write path is
// enabled by assumption (ADR-011). This is the single safe wiring point for
// real Typora build probes.

export const CAPABILITY_GATES = ['G-WRITE', 'G-BULK', 'G-CLIP', 'G-FIELD'];

/** Gates are all unknown (closed) unless a probe explicitly opens them. */
export function defaultCapabilities() {
  return Object.freeze(Object.fromEntries(CAPABILITY_GATES.map(g => [g, 'unknown'])));
}

/**
 * Normalize explicit probe results into a capability snapshot.
 * - only 'available' opens a gate;
 * - 'blocked', 'unknown', booleans and missing entries stay closed;
 * - unknown gate names are ignored, so a typo can never enable a write.
 */
export function resolveCapabilities(overrides = {}) {
  const result = {};
  for (const gate of CAPABILITY_GATES) {
    const value = overrides?.[gate];
    result[gate] = value === 'available' ? 'available' : 'unknown';
  }
  return Object.freeze(result);
}

export function assertNoForbiddenCommands(ids = []) {
  const present = ids.filter(id => FORBIDDEN_COMMANDS.includes(id));
  if (present.length) throw new Error('forbidden commands registered: ' + present.join(','));
  return true;
}

/** Gate required by a command id (null = none). */
export function commandGate(commandId) {
  return COMMAND_CATALOG.find(c => c.id === commandId)?.gate ?? null;
}

/** Check a command's capability before registering or invoking it. */
export function commandPermitted(commandId, capabilities = {}) {
  const gate = commandGate(commandId);
  if (gate === null) return false; // unknown id -> never
  if (gate === 'none') return true;
  const state = capabilities?.[gate];
  return state === true || state === 'available';
}

/**
 * Commands the page can actually carry out through the command->panel bridge.
 * `toggle-review-panel` needs a host panel-open API; without a verified one it
 * must not silently no-op, so it is excluded and reported instead.
 */
export const PAGE_DISPATCHABLE = new Set(
  COMMAND_CATALOG.map(c => c.id).filter(id => id !== 'toggle-review-panel'),
);

export function isPageDispatchable(id) {
  return PAGE_DISPATCHABLE.has(id);
}

/**
 * Prepare the pure-text clipboard payload from a Clean Text projection value.
 * Returns ok=false when the value is missing; never fabricates content.
 */
export function prepareClipboardPayload(cleanText) {
  if (typeof cleanText !== 'string') return { ok: false, code: 'unsupported' };
  return { ok: true, text: cleanText };
}

/** Map a clipboard host result to a user-facing status code. */
export function clipboardResult({ available, wrote }) {
  if (!available) return 'unsupported';
  if (!wrote) return 'failed';
  return 'done';
}

// ---- Shared capability snapshot (Worker -> page) ----
//
// The page can't call the Worker directly, so the Worker publishes its per-build
// capability states into shared storage and the page uses them to keep gated
// controls (e.g. clipboard copy) disabled until the gate is proven. Nothing is
// enabled by assumption.
export const CAPABILITY_KEY = 'review-capabilities';

export function capabilityRecord(capabilities = {}, now = Date.now()) {
  return { capabilities: { ...capabilities }, publishedAt: now };
}

/** True only when the clipboard gate is explicitly available. */
export function clipboardEnabled(capabilities) {
  const state = capabilities?.['G-CLIP'];
  return state === true || state === 'available';
}

/** Gate state reader used by the page for write/bulk/bulk controls. */
export function gateAvailable(capabilities, gate) {
  const state = capabilities?.[gate];
  return state === true || state === 'available';
}

/**
 * Whether a page action may be offered. Write-class ops need G-WRITE and the
 * bulk op needs G-BULK; a read-only op is always allowed. This keeps panel
 * buttons from appearing usable on an unproven build.
 */
export function operationEnabled(op, capabilities) {
  if (op === 'accept-all') return gateAvailable(capabilities, 'G-BULK');
  if (['change-accept', 'change-reject', 'highlight-delete', 'highlight-resolve', 'comment-delete', 'comment-resolve',
    'comment-edit', 'comment-reply', 'comment-edit-reply', 'comment-type', 'comment-inline-reply'].includes(op)) {
    return gateAvailable(capabilities, 'G-WRITE');
  }
  return true;
}

// ---- Command -> L1 action bridge (one-way, short-lived) ----
//
// Commands that only change panel state (toggle accepted view, refresh) can't
// call the page directly across the sandbox. The Worker sends short-lived
// actions to the Broker, which publishes the ordered records for the page.
export const COMMAND_ACTION_KEY = 'review-command-action';

/**
 * A unique token. `Date.now()` alone repeats within the same millisecond, and a
 * repeated token is silently de-duplicated by the page, so a fast double
 * invocation would drop the second command. Prefer crypto randomness.
 */
export function newActionToken() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Build the record the Worker stores to ask the page to perform `action`. */
export function commandActionRecord(action, { first, hash, token = newActionToken(), ttlMs = 5000, now = Date.now() } = {}) {
  return { action, first, hash, token, expires: now + ttlMs };
}

/**
 * Decide whether a polled record should fire, given the last token the page
 * already handled. Returns { fire, action, token } and never fires an expired
 * or already-handled record.
 */
export function decideCommandAction(record, lastToken, now = Date.now()) {
  if (!record || typeof record !== 'object' || typeof record.action !== 'string') {
    return { fire: false };
  }
  if (!Number.isFinite(record.expires) || record.expires <= now ||
      typeof record.token !== 'string' || !record.token || record.token === lastToken) return { fire: false };
  return { fire: true, action: record.action, token: record.token };
}

