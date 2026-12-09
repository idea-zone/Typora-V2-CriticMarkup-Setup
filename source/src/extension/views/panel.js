import { createReviewSession } from './session.js';
import { BULK_RECOVERY_ACTION, BULK_VERIFY_PHASE, digest, panelRequest, pause, requestSourceLines } from './requests.js';
import { sourceLineForAnchor } from './source-lines.js';
import { isRevisionKind, projectReviewDocument } from './resolution.js';
import { SELECTABLE_TYPE_TAGS } from './thread.js';
import { acceptAllPrompt, commandPanelAction, itemToken, copyGuard, rebindCommentDraft } from './panel-ops.js';
import { createInlineDraft, element } from './panel-draft.js';
import { createPanel, threadCanReply } from './panel-ui.js';
import { editMessages } from './edit.js';
import { isReadOnlyCommentItem } from './tokens.js';
import { normalizeBlocks, snapshotDigest } from './snapshot.js';
import { loadSettings } from './settings.js';
import { BULK_RECOVERY_KEY, BULK_SNAPSHOT_LIMIT, isBulkSnapshotId } from './transaction.js';
import {
  COMMAND_ACTION_KEY, decideCommandAction, CAPABILITY_KEY, clipboardEnabled, gateAvailable, operationEnabled,
  prepareClipboardPayload, clipboardResult,
} from './commands.js';

const view = window.typora?.view;
const tools = [...document.querySelectorAll('[data-action]')];
const selectionSlot = document.getElementById('selection-draft');
const feedback = document.getElementById('edit-feedback');
const editAvailability = document.getElementById('edit-availability');
const actionHandlers = new Map();
let first;
let blocks;
let generation = 0;
let pageActive = true;
let busy = false;
let selectionDraft;
let footnoteCommentsEnabled = true;
let viewSettings = loadSettings();
let settingsRequest = 0;
let capabilities = {};

function actionsEnabled(op) {
  return typeof actionHandlers.get(op) === 'function' && operationEnabled(op, capabilities);
}

function dispatchAction(op, payload) {
  const item = payload.item ?? payload;
  const index = panel.snapshot();
  const snapshot = blocks;
  if (!actionsEnabled(op) || isReadOnlyCommentItem(item)) return 'unsupported';
  if (!snapshot || !index?.items.includes(item)) return 'stale';
  return actionHandlers.get(op)(payload, cardContext(snapshot, index));
}

function cardContext(snapshot, index) {
  const epoch = generation;
  const current = () => pageActive && generation === epoch && gateAvailable(capabilities, 'G-WRITE');
  const beforeConfirm = () => current() && blocks === snapshot && panel.snapshot() === index;
  return { snapshot, current, beforeConfirm };
}

function captureDraft(target) {
  const index = panel.snapshot();
  if (!actionsEnabled(target.op) || !blocks || !index?.items.includes(target.item)) return null;
  return { ...target, card: cardContext(blocks, index) };
}

function messageAt(item, threadIndex, replyIndex) {
  const thread = item.threads[threadIndex];
  return replyIndex < 0 ? thread?.first : thread?.replies[replyIndex];
}

function resolveDraft({ item, card, threadIndex, replyIndex, op }) {
  if (!card.current() || !actionsEnabled(op)) return null;
  const currentItem = rebindCommentDraft(item, card.snapshot, panel.snapshot(), blocks);
  if (!currentItem || isReadOnlyCommentItem(currentItem)) return null;
  const message = messageAt(currentItem, threadIndex, replyIndex);
  if (!message || message.reviewWrapped || (op === 'comment-inline-reply' && !threadCanReply(currentItem.threads[threadIndex]))) return null;
  return { item: currentItem, threadIndex, replyIndex };
}

const panel = createPanel((id, reply) => session.locate(id, reply), {
  actionsEnabled, writesBusy: () => busy, dispatchAction, captureDraft, resolveDraft,
  replyDefaults: () => ({ author: viewSettings.commentAuthor,
    type: SELECTABLE_TYPE_TAGS.includes(viewSettings.commentType) ? viewSettings.commentType : 'NOTE' }),
  onIndex: (index, snapshot) => {
    updateTools();
    if (snapshot) void loadSourceLines(index, snapshot);
  },
});

async function refreshViewSettings() {
  const request = ++settingsRequest;
  try {
    const settings = await view.settings();
    if (!pageActive || request !== settingsRequest) return;
    viewSettings = loadSettings(settings);
    panel.setSettings(settings, viewSettings.resolutionMode);
    updateTools();
    const enabled = settings?.footnoteCommentsEnabled !== false;
    if (enabled === footnoteCommentsEnabled) return;
    footnoteCommentsEnabled = enabled;
    if (Array.isArray(blocks)) {
      if (confirmDialog.open) confirmDialog.close('cancel');
      void session.receive({ blocks }, { footnoteCommentsEnabled });
    }
  } catch {
    // Preserve the last settings snapshot if the host cannot read it.
  }
}

async function loadSourceLines(index, snapshot) {
  if (!index.items.length || index.missingSource) return;
  const current = () => pageActive && panel.snapshot() === index;
  const blockIds = index.items.map(item => item.anchor.range.blockId);
  const result = await requestSourceLines(view, snapshot, current, blockIds);
  if (!current() || !result.size) return;
  const blocksById = new Map(snapshot.blocks.map(block => [block.blockId, block]));
  const lines = new Map();
  for (const item of index.items) {
    const line = sourceLineForAnchor(result, blocksById.get(item.anchor.range.blockId), item.anchor);
    if (line !== undefined) lines.set(item.id, line);
  }
  panel.setLines(index, lines);
}

function restoreTriggerFocus(trigger, epoch) {
  if (generation === epoch && trigger?.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
}

const selectionChanged = '原选区所在块已变化。草稿仍可查看和复制。';
const selectionExpired = '原选区已过期。重新使用工具可以保留草稿并选择新的写入位置。';
function settleSelectionDraft(draft, input) {
  if (!draft.resolve) return;
  clearTimeout(draft.timer);
  const resolve = draft.resolve;
  draft.resolve = undefined;
  resolve(input);
}

function clearSelectionDraft(restoreFocus = false) {
  const draft = selectionDraft;
  if (!draft) return;
  selectionDraft = undefined;
  settleSelectionDraft(draft, null);
  draft.attempt.trigger?.setAttribute('aria-expanded', 'false');
  draft.editor.form.remove();
  if (restoreFocus) restoreTriggerFocus(draft.attempt.trigger, draft.attempt.epoch);
}

function refreshSelectionDraft() {
  const draft = selectionDraft;
  if (!draft) return;
  if (draft.resolve && !draft.active()) {
    draft.error = Date.now() >= draft.expires ? selectionExpired : selectionChanged;
    settleSelectionDraft(draft, null);
  }
  draft.editor.setState({ blocked: !draft.resolve, pending: draft.submitted, message: draft.error });
}

function askForToolbarInput(attempt, selected, expires, active) {
  const { action, trigger } = attempt;
  const retained = selectionDraft?.attempt.action === action ? selectionDraft.editor.values() : {};
  clearSelectionDraft();
  const draft = { attempt, active, expires };
  draft.editor = createInlineDraft({
    kind: action, author: viewSettings.commentAuthor, type: retained.type ?? viewSettings.commentType,
    body: retained.body, original: selected,
    cancel: () => clearSelectionDraft(true),
    submit(values) {
      refreshSelectionDraft();
      if (!draft.resolve) return;
      draft.submitted = true;
      settleSelectionDraft(draft, action === 'comment' ? values : values.body);
      refreshSelectionDraft();
    },
  });
  const result = new Promise(resolve => { draft.resolve = resolve; });
  draft.timer = setTimeout(refreshSelectionDraft, Math.max(0, expires - Date.now()));
  selectionDraft = draft;
  trigger?.setAttribute('aria-expanded', 'true');
  selectionSlot.append(draft.editor.form);
  refreshSelectionDraft();
  draft.editor.input.focus();
  return result;
}

function finishToolbarInput(attempt, code) {
  const draft = selectionDraft;
  if (draft?.attempt !== attempt) return;
  if (code === 'done' || (code === 'cancel' && !draft.error)) {
    clearSelectionDraft();
    return;
  }
  draft.submitted = false;
  draft.error ||= `${editMessages[code] ?? editMessages.failed} 重新使用工具可保留草稿并选取写入位置。`;
  refreshSelectionDraft();
}

// All editor interaction stays behind the Worker exchange and the public Detail View APIs.
async function interact({ phase, range, hash, expires, opening }, current, attempt) {
  if (!['input', 'select', 'replace'].includes(phase) || !range) return {};
  const { blockId, start: from, end: to } = range;
  const readBlock = () => {
    const matches = blocks?.filter(block => block.id === blockId);
    return matches?.length === 1 ? matches[0] : null;
  };
  const block = readBlock();
  const source = block?.text;
  const active = () => {
    if (!current() || expires <= Date.now()) return false;
    const latest = readBlock();
    return latest?.text === source && latest?.type === block?.type;
  };
  const valid = typeof source === 'string' && Number.isInteger(from) && Number.isInteger(to) &&
    from >= 0 && from <= to && to <= source.length && await digest(source) === hash && active();
  if (phase === 'input') {
    if (!valid || !attempt) return { input: null };
    const input = await askForToolbarInput(attempt, source.slice(from, to), expires, active);
    return { input, stillValid: active };
  }
  if (phase === 'select') return { selected: valid && await view.reveal({ blockId, from, to }) !== false && active() };
  return { applied: valid && typeof opening === 'string' && await view.insertMarkdown(opening) === true };
}

function updateTools() {
  const index = panel.snapshot();
  let reason = '';
  if (!gateAvailable(capabilities, 'G-WRITE')) {
    reason = viewSettings.experimentalWriteEnabled ? '当前 Typora 构建未启用选区写入。'
      : '选区写入未启用。请在扩展设置中开启「启用实验性选区写入」，然后重新打开侧栏。';
  } else if (!index) reason = '请等待当前文档加载后再写入选区。';
  editAvailability.textContent = reason;
  for (const button of tools) {
    button.disabled = !pageActive || !!reason || busy || first == null;
    button.title = reason || button.getAttribute('aria-label');
  }
  panel.refreshActions();
  refreshSelectionDraft();
  refreshClipboard();
  refreshAcceptAll();
}

const usesViewWrite = () => typeof view?.reveal === 'function' && typeof view?.insertMarkdown === 'function';

async function runTool(action, trigger = tools.find(button => button.dataset.action === action)) {
  if (!pageActive || !gateAvailable(capabilities, 'G-WRITE') || !panel.snapshot()) return 'unsupported';
  if (busy || first == null) return 'busy';
  const epoch = generation;
  const attempt = { action, trigger, epoch };
  busy = true;
  updateTools();
  feedback.textContent = '';
  try {
    const current = () => pageActive && generation === epoch && gateAvailable(capabilities, 'G-WRITE');
    const code = await panelRequest(view, first, { action, ...(usesViewWrite() && { viaView: true }) }, current,
      state => interact(state, current, attempt));
    finishToolbarInput(attempt, code);
    if (generation === epoch) feedback.textContent = editMessages[code] ?? editMessages.failed;
    return code;
  } finally {
    busy = false;
    updateTools();
    restoreTriggerFocus(trigger, epoch);
  }
}

function runCursorOp(op) {
  const epoch = generation;
  const current = () => pageActive && generation === epoch && gateAvailable(capabilities, 'G-WRITE');
  return runAction(() => panelRequest(view, first, { action: 'cursor-op', op }, current));
}

for (const button of tools) {
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', () => void runTool(button.dataset.action, button));
}

async function submitCardRange({ snapshot, current, beforeConfirm }, operation, expected) {
  if (!beforeConfirm()) return 'stale';
  const hash = await digest(expected);
  const viaView = usesViewWrite();
  return panelRequest(view, snapshot[0]?.id ?? snapshot[0]?.blockId, { ...operation, expected, hash, ...(viaView && { viaView }) },
    current, viaView ? state => interact(state, beforeConfirm) : undefined, beforeConfirm);
}

function sourceForItem(snapshot, item) {
  const blockId = item.anchor.range.blockId;
  const matches = snapshot.filter(block => (block.id ?? block.blockId) === blockId);
  const block = matches.length === 1 ? matches[0] : null;
  const source = block?.text ?? block?.source;
  return typeof source === 'string' && !block.missingSource ? { blockId, source } : null;
}

function resolutionRequest(card, item, decision, { threadIndex, messageStart } = {}) {
  const target = sourceForItem(card.snapshot, item);
  if (!target) return 'stale';
  const token = itemToken(item, target.source);
  if (!token) return 'unsupported';
  return submitCardRange(card, {
    action: 'resolve', blockId: target.blockId, start: token.from, end: token.to,
    reviewAnchor: item.anchor.range.start, decision,
    ...(threadIndex !== undefined && { threadIndex }), ...(messageStart !== undefined && { messageStart }),
  }, token.raw);
}

function commentEditRequest(card, item, body, type, message) {
  const target = sourceForItem(card.snapshot, item);
  if (!target || !message || !item.comments.includes(message)) return 'stale';
  if (message.reviewWrapped || isReadOnlyCommentItem(item)) return 'unsupported';
  const { start, end } = message.range;
  return submitCardRange(card, {
    action: 'thread-replace', blockId: target.blockId, start, end, commentBody: body, commentType: type,
  }, target.source.slice(start, end));
}

function commentReplyRequest(card, item, body, threadIndex, replyIndex, replyCategory) {
  const source = sourceForItem(card.snapshot, item);
  const thread = item.threads[threadIndex];
  const target = messageAt(item, threadIndex, replyIndex);
  if (!source || !thread || !target) return 'stale';
  if (!threadCanReply(thread)) return 'unsupported';
  const start = thread.first.range.start;
  const end = (thread.replies.at(-1) ?? thread.first).range.end;
  return submitCardRange(card, {
    action: 'thread-replace', blockId: source.blockId, start, end,
    replyBody: body, replyTarget: target.range.start, replyCategory,
  }, source.source.slice(start, end));
}

async function runAction(fn, requiresDocument = true, requiredGate = 'G-WRITE') {
  if (!pageActive || (requiredGate && !gateAvailable(capabilities, requiredGate)) ||
      (requiresDocument && first == null)) return 'unsupported';
  if (busy) return 'busy';
  const trigger = document.activeElement;
  const epoch = generation;
  busy = true;
  updateTools();
  feedback.textContent = '';
  try {
    const code = await fn();
    if (generation === epoch) feedback.textContent = bulkResults[code] ?? editMessages[code] ?? editMessages.failed;
    return code;
  } finally {
    busy = false;
    updateTools();
    restoreTriggerFocus(trigger, epoch);
  }
}

for (const decision of ['accept', 'reject']) {
  actionHandlers.set(`change-${decision}`, (item, card) => runAction(() => resolutionRequest(card, item, decision)));
}
for (const decision of ['delete', 'resolve']) {
  actionHandlers.set(`highlight-${decision}`, (item, card) => runAction(() => resolutionRequest(card, item, decision)));
  actionHandlers.set(`comment-${decision}`, (target, card) => runAction(() => resolutionRequest(card, target.item, decision, target)));
}
for (const op of ['comment-edit', 'comment-edit-reply']) {
  actionHandlers.set(op, ({ item, threadIndex, replyIndex, body, type }, card) => runAction(() =>
    commentEditRequest(card, item, body, type, messageAt(item, threadIndex, replyIndex))));
}
actionHandlers.set('comment-type', ({ item, comment, type }, card) => runAction(() =>
  commentEditRequest(card, item, comment.body, type, comment)));
actionHandlers.set('comment-inline-reply', ({ item, body, type, threadIndex, replyIndex }, card) => runAction(() =>
  commentReplyRequest(card, item, body, threadIndex, replyIndex, type)));

async function checkLocation(snapshot, anchor, current, verifyCaret) {
  const epoch = generation;
  const { blockId, start, end } = anchor.range;
  const hash = await digest(anchor.expectedText);
  return panelRequest(view, snapshot.blocks[0]?.blockId,
    { action: 'locate', blockId, start, end, hash, verifyCaret }, () => current() && generation === epoch);
}

const mapping = view?.storage && {
  mapRange: (block, range) => ({ blockId: block.blockId, from: range.start, to: range.end }),
  async confirmCurrent(snapshot, anchor, current) {
    return await checkLocation(snapshot, anchor, current, false) === 'block';
  },
  confirmCaret: (snapshot, anchor, current) => checkLocation(snapshot, anchor, current, true),
};
const session = createReviewSession({ view, display: panel, mapping });

const copyButton = document.getElementById('copy-clean');
const copyFeedback = document.getElementById('copy-feedback');
let clipboardReady = false;
let copying = false;
let copySnapshot = null;
let capabilityRequest = 0;

function refreshClipboard() {
  const index = panel.snapshot();
  if (!pageActive || !clipboardReady || !index || index.missingSource || !blocks) {
    copySnapshot = null;
  } else if (copySnapshot?.index !== index) {
    const { cleanText } = projectReviewDocument(index, normalizeBlocks(blocks));
    copySnapshot = { index, cleanText };
  }
  const blocked = copyGuard(copySnapshot?.cleanText);
  copyButton.hidden = !clipboardReady;
  copyButton.disabled = busy || copying || !!blocked;
  copyButton.title = clipboardReady
    ? blocked ?? '复制传统全部接受后的纯文本，不修改文档'
    : '剪贴板能力未通过门禁，暂不可用';
}

async function loadCapabilities() {
  const request = ++capabilityRequest;
  const couldWrite = gateAvailable(capabilities, 'G-WRITE');
  try {
    const record = await view?.storage?.get(CAPABILITY_KEY);
    if (!pageActive || request !== capabilityRequest) return;
    capabilities = record?.capabilities ?? {};
    clipboardReady = clipboardEnabled(capabilities);
  } catch {
    if (!pageActive || request !== capabilityRequest) return;
    capabilities = {};
    clipboardReady = false;
  }
  const index = panel.snapshot();
  if (index && couldWrite !== gateAvailable(capabilities, 'G-WRITE')) panel.index(index, false);
  updateTools();
}

copyButton.addEventListener('click', async () => {
  if (copyButton.disabled) return;
  const snapshot = copySnapshot;
  if (!snapshot || snapshot.index !== panel.snapshot()) return;
  const payload = prepareClipboardPayload(snapshot.cleanText);
  const blocked = copyGuard(payload.ok ? payload.text : null);
  if (blocked) return;
  copying = true;
  refreshClipboard();
  copyFeedback.textContent = '';
  let available = false;
  let wrote = false;
  try {
    if (navigator.clipboard?.writeText) {
      available = true;
      await navigator.clipboard.writeText(payload.text);
      wrote = true;
    }
  } catch {
    wrote = false;
  }
  copying = false;
  if (!pageActive || !clipboardEnabled(capabilities)) return;
  refreshClipboard();
  if (snapshot !== copySnapshot) return;
  const code = clipboardResult({ available, wrote });
  copyFeedback.textContent = code === 'done'
    ? '已复制干净文本（文档未修改）。'
    : code === 'unsupported'
      ? '当前环境没有剪贴板接口，无法复制。'
      : '复制失败，请检查剪贴板权限后重试。';
});

const bulkMoreButton = document.getElementById('bulk-more');
const bulkActions = document.getElementById('bulk-actions');
const acceptAllButton = document.getElementById('accept-all');
const rejectAllButton = document.getElementById('reject-all');
const bulkButtons = [[acceptAllButton, 'accept'], [rejectAllButton, 'reject']];
const confirmDialog = document.getElementById('confirm-dialog');
const bulkRecovery = document.getElementById('bulk-recovery');
const bulkRecoveryItems = document.getElementById('bulk-recovery-items');
let displayedRecovery = [];
const bulkResults = {
  'bulk-read-only': 'Typora 未授予正文编辑权，批量操作未写入。若文档处于只读模式，请先退出。',
  'bulk-read-only-cleanup-pending': '文档处于只读状态，正文未修改。事务备份将重试清理。',
  'bulk-unidentified': '无法确认当前未命名文档。请重新打开审批侧栏后重试。',
  recovery: '批量审批未能确认恢复，请查看本地备份提示。',
  verify: '批量审批校验失败，已恢复原文。',
  backup: '无法验证事务备份，已停止批量审批。',
  'done-cleanup-pending': '批量审批已完成，备份清理将重试。',
  'verify-cleanup-pending': '已恢复原文，备份清理将重试。',
  'failed-cleanup-pending': '批量审批失败，备份清理将重试。',
  'stale-cleanup-pending': '正文已变化，备份清理将重试。',
  'snapshot-retained': '已确认保留备份。',
  'snapshot-removed': '已删除备份。',
  'snapshot-failed': '无法验证备份操作结果，请刷新后重试。',
  'snapshot-stale': '备份状态已变化，请刷新后重试。',
  'snapshot-limit': `本地备份已达 ${BULK_SNAPSHOT_LIMIT} 份上限。请清理不再需要的备份后重试。`,
};

function renderBulkRecovery(summary) {
  const entries = Array.isArray(summary?.recovery) ? summary.recovery
    .filter(entry => isBulkSnapshotId(entry?.snapshotId) && Number.isFinite(Date.parse(entry.createdAt)))
    .map(({ snapshotId, createdAt, retained }) => ({ snapshotId, createdAt, retained: retained === true })) : [];
  const count = entries.length;
  const latest = entries[0]?.snapshotId;
  const messages = [];
  if (Number.isSafeInteger(count) && count > 0 && isBulkSnapshotId(latest)) {
    messages.push(`有 ${count} 份批量审批备份待处理。最近的备份编号为 ${latest}。`);
  }
  if (Number.isSafeInteger(summary?.cleanupPending) && summary.cleanupPending > 0) {
    messages.push(`有 ${summary.cleanupPending} 份已结束的事务备份等待重试清理。`);
  }
  const text = messages.join(' ');
  if (bulkRecovery.textContent !== text) bulkRecovery.textContent = text;
  bulkRecovery.hidden = !text;
  if (JSON.stringify(entries) === JSON.stringify(displayedRecovery)) return;
  displayedRecovery = entries;
  bulkRecoveryItems.hidden = !entries.length;
  const fragment = document.createDocumentFragment();
  for (const entry of entries) {
    const row = element('li', '', `${entry.snapshotId} · ${entry.createdAt}`);
    if (entry.retained) row.append(element('span', '', ' 已确认保留'));
    else row.append(recoveryButton('确认保留', entry, 'retain'));
    row.append(recoveryButton('清理备份', entry, 'remove'));
    fragment.append(row);
  }
  bulkRecoveryItems.replaceChildren(fragment);
}

function recoveryButton(label, entry, decision) {
  const button = element('button', '', label);
  button.type = 'button';
  button.setAttribute('aria-label', `${label} ${entry.snapshotId}`);
  button.addEventListener('click', () => runAction(async () => {
    const epoch = generation;
    const current = () => generation === epoch;
    const targetExists = () => displayedRecovery.includes(entry);
    if (!targetExists()) return 'snapshot-stale';
    if (decision === 'remove') {
      const confirmed = await askConfirm({
        title: '清理本地备份', message: `永久删除备份 ${entry.snapshotId}？正文不会变化。`,
        cancelLabel: '取消', confirmLabel: '永久删除备份',
      });
      if (confirmed !== 'confirm') return 'cancel';
    }
    const { snapshotId, createdAt } = entry;
    const code = await panelRequest(view, null, { action: BULK_RECOVERY_ACTION, snapshotId, createdAt, decision },
      current, undefined, targetExists);
    return code === 'stale' ? 'snapshot-stale' : code;
  }, false, 'G-BULK'));
  return button;
}

function reviewStats() {
  const changes = (panel.snapshot()?.items ?? []).filter(item => isRevisionKind(item.kind) && !item.reviewWrapped).length;
  return { changes };
}

function refreshAcceptAll() {
  const stats = reviewStats();
  const canBulk = pageActive && operationEnabled('accept-all', capabilities);
  if (!canBulk) bulkActions.hidePopover?.();
  bulkMoreButton.hidden = !canBulk;
  for (const [button, decision] of bulkButtons) {
    button.disabled = !canBulk || !acceptAllPrompt(stats, decision) || busy || first == null || !!panel.snapshot()?.missingSource;
  }
}

function askConfirm(prompt) {
  document.getElementById('confirm-title').textContent = prompt.title;
  document.getElementById('confirm-message').textContent = prompt.message;
  document.getElementById('confirm-cancel').textContent = prompt.cancelLabel;
  document.getElementById('confirm-ok').textContent = prompt.confirmLabel;
  confirmDialog.returnValue = '';
  confirmDialog.showModal();
  document.getElementById('confirm-cancel').focus();
  return new Promise(resolve => {
    confirmDialog.addEventListener('close', () => resolve(confirmDialog.returnValue), { once: true });
  });
}

function cancelConfirm() { confirmDialog.close('cancel'); }
let pressedBackdrop = false;
function outsideConfirm(event) {
  if (event.target !== confirmDialog) return false;
  const { left, right, top, bottom } = confirmDialog.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}
confirmDialog.addEventListener('pointerdown', event => { pressedBackdrop = outsideConfirm(event); });
confirmDialog.addEventListener('click', event => {
  if (pressedBackdrop && outsideConfirm(event)) cancelConfirm();
  pressedBackdrop = false;
});
confirmDialog.addEventListener('cancel', event => {
  event.preventDefault();
  cancelConfirm();
});
confirmDialog.addEventListener('close', () => { pressedBackdrop = false; });
document.getElementById('confirm-cancel').addEventListener('click', cancelConfirm);
document.getElementById('confirm-ok').addEventListener('click', () => confirmDialog.close('confirm'));

async function verifyBulkDocument({ hash, expires }, current) {
  const deadline = Math.min(expires, Date.now() + 1500);
  while (current() && Date.now() < deadline) {
    const snapshot = blocks;
    try {
      if (Array.isArray(snapshot) && await snapshotDigest(snapshot) === hash && current() && blocks === snapshot) {
        return { verified: true, stillValid: () => current() && blocks === snapshot };
      }
    } catch { return { verified: false }; }
    await pause(75);
  }
  return { verified: false };
}

function runBulkDecision(decision) {
  return runAction(async () => {
    const prompt = acceptAllPrompt(reviewStats(), decision);
    const snapshot = blocks;
    const index = panel.snapshot();
    const epoch = generation;
    if (!prompt || !snapshot || !index || index.missingSource || !operationEnabled('accept-all', capabilities)) return 'unsupported';
    if (await askConfirm(prompt) !== 'confirm') return 'cancel';
    const hash = await snapshotDigest(snapshot);
    const current = () => pageActive && generation === epoch && operationEnabled('accept-all', capabilities);
    const beforeConfirm = () => current() && panel.snapshot() === index && blocks === snapshot;
    if (!beforeConfirm()) return 'stale';
    const focusEditor = typeof view?.reveal === 'function';
    return panelRequest(view, snapshot[0]?.id ?? snapshot[0]?.blockId, {
      action: 'bulk-accept', decision, hash, focusEditor, verifyDocument: true,
    }, current, state => {
      if (state.phase === BULK_VERIFY_PHASE) return verifyBulkDocument(state, current);
      return state.phase === 'select' && focusEditor ? interact(state, current) : { selected: false };
    }, beforeConfirm);
  }, true, 'G-BULK');
}
for (const [button, decision] of bulkButtons) {
  button.addEventListener('click', () => {
    bulkActions.hidePopover?.();
    void runBulkDecision(decision);
  });
}

actionHandlers.set('accept-all', () => acceptAllButton.click());

if (typeof view?.settings === 'function') {
  void refreshViewSettings();
  window.addEventListener('focus', refreshViewSettings);
}
let unsubscribe;
if (view?.onDocument) {
  unsubscribe = view.onDocument(payload => {
    if (!pageActive) return;
    if (confirmDialog.open) cancelConfirm();
    blocks = payload?.blocks;
    first = blocks?.[0]?.id;
    if (payload?.switched || first == null) {
      generation++;
      clearSelectionDraft();
      bulkActions.hidePopover?.();
      feedback.textContent = '';
    }
    copyFeedback.textContent = '';
    void session.receive(payload, { footnoteCommentsEnabled });
    updateTools();
  });
} else {
  panel.status('unavailable');
}
window.addEventListener('pagehide', () => {
  pageActive = false;
  unsubscribe?.();
  generation++;
  first = undefined;
  blocks = undefined;
  if (confirmDialog.open) cancelConfirm();
  clearSelectionDraft();
  session.hide();
  updateTools();
}, { once: true });

if (view?.storage) {
  const attemptedCommands = new Map();
  let polling = false;
  async function pollCommandAction() {
    if (polling || !pageActive) return;
    polling = true;
    try {
      await loadCapabilities();
      if (!pageActive) return;
      await view.storage.get(BULK_RECOVERY_KEY).then(summary => {
        if (pageActive) renderBulkRecovery(summary);
      }).catch(() => {});
      if (!pageActive) return;
      const records = await view.storage.get(COMMAND_ACTION_KEY);
      const snapshot = blocks;
      if (!pageActive || busy || first == null || !Array.isArray(records)) return;
      const now = Date.now();
      for (const [token, expires] of attemptedCommands) {
        if (expires <= now) attemptedCommands.delete(token);
      }
      const candidates = records.filter(record => decideCommandAction(record, undefined, now).fire &&
        record.first === first && !attemptedCommands.has(record.token));
      if (!candidates.length) return;
      const hash = await snapshotDigest(snapshot);
      const record = candidates.find(candidate => candidate.hash === hash && candidate.expires > Date.now());
      if (!pageActive || !record || busy || blocks !== snapshot) return;
      const plan = commandPanelAction(record.action);
      if (!plan) return;
      attemptedCommands.set(record.token, record.expires);
      const current = () => pageActive && blocks === snapshot && record.expires > Date.now();
      const owner = await panelRequest(view, record.first, {
        action: 'command-owner', hash: record.hash, token: record.token,
      }, current);
      if (owner !== 'command-ready' || !current()) return;
      if (plan.kind === 'tool') { void runTool(plan.action); return; }
      if (plan.kind === 'cursor') { void runCursorOp(plan.op); return; }
      if (plan.action === 'refresh-review-panel') {
        copyFeedback.textContent = '';
        void session.receive({ blocks }, { footnoteCommentsEnabled });
        updateTools();
      } else if (plan.action === 'accept-all') {
        acceptAllButton.click();
      } else if (plan.action === 'copy-clean') {
        copyButton.click();
      }
    } catch { /* best effort */ }
    finally { polling = false; }
  }
  const pollTimer = setInterval(pollCommandAction, 800);
  void pollCommandAction();
  void view.postMessage?.({ type: 'review-wake' }).catch(() => {});
  window.addEventListener('pagehide', () => clearInterval(pollTimer), { once: true });
}
