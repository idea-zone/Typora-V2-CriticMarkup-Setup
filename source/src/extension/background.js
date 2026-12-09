import { BULK_RECOVERY_ACTION, BULK_VERIFY_PHASE, prefix } from './views/requests.js';
import { BULK_RECOVERY_KEY, BULK_SNAPSHOT_LIMIT, isBulkSnapshotId, manageBulkSnapshot, scanBulkSnapshots } from './views/transaction.js';
import { COMMAND_ACTION_KEY, decideCommandAction, isPageDispatchable } from './views/commands.js';
import { SOURCE_LINES_ACTION, sourceLineIds, verifiedLineMap } from './views/source-lines.js';

// Every participating main worker registers before its page wake resolves.
// A native window that has never loaded this extension cannot send a request.
export function uniqueOwner(windows, votes) {
  if (!windows.length || windows.some(id => !votes.has(id))) return null;
  const matches = windows.filter(id => votes.get(id));
  return matches.length === 1 ? matches[0] : null;
}

export function activate({ subscriptions }) {
  const { runtime, storage } = typora;
  const ports = new Map();
  const jobs = new Map();
  const commands = new Map();
  let publishedCommands;

  async function publishCommands() {
    for (const [token, { record, id, port }] of commands) {
      if (record.expires <= Date.now() || ports.get(id) !== port) commands.delete(token);
    }
    const records = [...commands.values()].map(({ record }) => record);
    const serialized = JSON.stringify(records);
    if (serialized === publishedCommands) return;
    await storage.set(COMMAND_ACTION_KEY, records);
    publishedCommands = serialized;
  }
  let activeBulk = null;
  let checking = false;
  let nextRecoveryScan = 0;
  let publishedRecovery;

  async function refreshRecovery(keys) {
    if (activeBulk || Date.now() < nextRecoveryScan) return;
    nextRecoveryScan = Date.now() + 5000;
    const summary = await scanBulkSnapshots(storage, keys);
    const serialized = JSON.stringify(summary);
    if (serialized === publishedRecovery) return;
    await storage.set(BULK_RECOVERY_KEY, summary);
    publishedRecovery = serialized;
  }

  function sameParticipants(job, windows) {
    return windows.length === job.participants.size &&
      windows.every(id => job.participants.has(id) && job.participants.get(id) === ports.get(id));
  }

  async function participatingWindows() {
    return (await runtime.windows()).filter(id => ports.has(id));
  }

  async function finish(key, code, lines, runningExpiry) {
    const latest = await storage.get(key);
    if (latest && (!lines || (latest.phase === 'running' && latest.expires === runningExpiry && runningExpiry > Date.now()))) {
      const result = { phase: 'result', code, expires: Date.now() + 12000 };
      if (lines) result.lines = lines;
      await storage.set(key, result);
    }
    jobs.delete(key);
  }

  subscriptions.push(runtime.onConnect(port => {
    const id = port.remote;
    ports.set(id, port);
    port.onDisconnect(() => {
      if (ports.get(id) === port) ports.delete(id);
      if (activeBulk?.port === port) activeBulk = null;
    });
    port.onMessage(message => {
      if (message.type === 'hello') {
        void port.postMessage({ type: 'ready' }).catch(() => {});
        return;
      }
      if (message.type === 'command') {
        const { record } = message;
        if (ports.get(id) === port && decideCommandAction(record).fire && isPageDispatchable(record.action) &&
            record.first != null && typeof record.hash === 'string' && !commands.has(record.token)) {
          commands.set(record.token, { record, id, port });
        }
        return;
      }
      if (message.type === 'complete' && activeBulk && activeBulk.key === message.key && activeBulk.port === port) {
        activeBulk = null;
        nextRecoveryScan = 0;
      }
      const job = jobs.get(message.key);
      if (!job || ports.get(id) !== port || job.participants.get(id) !== port) return;
      if (message.type === 'vote' && job.owner == null) job.votes.set(id, message.match);
      if (message.type === 'complete' && job.dispatched && job.owner === id) {
        if (job.lineIds) {
          if (job.result) return;
          const lines = message.code === SOURCE_LINES_ACTION && verifiedLineMap(message.lines, job.lineIds);
          if (lines) job.lines = [...lines];
          job.result = lines ? SOURCE_LINES_ACTION :
            ['busy', 'stale', 'unsupported'].includes(message.code) ? message.code : 'failed';
        } else {
          job.result = message.code;
        }
      }
      if (!job.lineIds && job.dispatched && job.owner === id) {
        const { type: phase, range, hash, opening } = message;
        if (['input', 'select', 'replace'].includes(phase)) {
          job.interaction = { phase, range, hash, opening };
        } else if (job.bulk && phase === BULK_VERIFY_PHASE && typeof hash === 'string') {
          job.interaction = { phase, hash };
        }
      }
    });
  }));

  async function tick() {
    if (checking) return;
    checking = true;
    try {
      await publishCommands().catch(() => {});
      const storageKeys = await storage.keys();
      await refreshRecovery(storageKeys).catch(() => {});
      const keys = storageKeys.filter(k => k.startsWith(prefix));
      for (const key of jobs.keys()) if (!keys.includes(key)) jobs.delete(key);
      for (const key of keys) {
        const req = await storage.get(key);
        if (!req) continue;
        if (req.expires <= Date.now()) {
          jobs.delete(key);
          await storage.remove(key);
          continue;
        }
        if (req.phase === 'result') continue;
        if (req.action === BULK_RECOVERY_ACTION) {
          if (req.phase !== 'request') { await finish(key, 'stale'); continue; }
          const current = async () => {
            const latest = await storage.get(key);
            return !activeBulk && latest?.phase === 'request' && latest.action === req.action &&
              latest.expires > Date.now() && latest.snapshotId === req.snapshotId &&
              latest.createdAt === req.createdAt && latest.decision === req.decision;
          };
          const code = activeBulk ? 'busy' : await manageBulkSnapshot(storage, req, current).catch(() => 'snapshot-failed');
          nextRecoveryScan = 0;
          await finish(key, code);
          continue;
        }
        const windows = await participatingWindows();
        let job = jobs.get(key);
        if (!job) {
          if (req.phase !== 'request') { await finish(key, 'stale'); continue; }
          if (!windows.length) continue;
          const participants = new Map(windows.map(id => [id, ports.get(id)]));
          const command = req.action === 'command-owner' ? commands.get(req.token) : undefined;
          if (req.action === 'command-owner' && (!command || command.record.first !== req.first || command.record.hash !== req.hash)) {
            await finish(key, 'stale');
            continue;
          }
          const lineIds = req.action === SOURCE_LINES_ACTION ? sourceLineIds(req.blockIds) : undefined;
          if (req.action === SOURCE_LINES_ACTION && !lineIds?.size) { await finish(key, 'stale'); continue; }
          job = { participants, votes: new Map(), bulk: req.action === 'bulk-accept', command, lineIds };
          jobs.set(key, job);
          await Promise.all([...participants.values()].map(port => port.postMessage({ type: 'inspect', key, req })));
          continue;
        }
        if (job.result && !job.lineIds) { await finish(key, job.result); continue; }
        if (!sameParticipants(job, windows)) {
          await finish(key, 'window');
          continue;
        }
        if (job.result) { await finish(key, job.result, job.lines, job.runningExpiry); continue; }
        if (req.phase === 'running' && job.interaction) {
          if (!(await storage.get(key))) continue;
          await storage.set(key, { expires: req.expires, ...job.interaction });
          delete job.interaction;
          continue;
        }
        if (['running', 'offer', 'input', 'select', 'replace', BULK_VERIFY_PHASE].includes(req.phase)) continue;
        if (req.phase === 'request') {
          if (job.votes.size < windows.length) continue;
          job.owner = uniqueOwner(windows, job.votes);
          if (job.owner == null) { await finish(key, 'window'); continue; }
          const latest = await storage.get(key);
          if (latest?.phase !== 'request' || latest.expires <= Date.now()) continue;
          if (!sameParticipants(job, await participatingWindows())) { await finish(key, 'window'); continue; }
          await storage.set(key, { phase: 'offer', expires: req.expires });
          continue;
        }
        if (req.phase !== 'confirmed' || job.owner == null) { await finish(key, 'stale'); continue; }
        if (job.dispatched) continue;
        if (job.bulk) {
          if (activeBulk) { await finish(key, 'busy'); continue; }
          // Count keys immediately before dispatch. The published summary can lag
          // and does not include malformed records or pending terminal cleanup.
          const snapshotKeys = await storage.keys().catch(() => null);
          if (!Array.isArray(snapshotKeys)) { await finish(key, 'backup'); continue; }
          if (snapshotKeys.filter(isBulkSnapshotId).length >= BULK_SNAPSHOT_LIMIT) {
            await finish(key, 'snapshot-limit');
            continue;
          }
        }
        const latest = await storage.get(key);
        if (latest?.phase !== 'confirmed' || latest.expires <= Date.now()) continue;
        const ownerPort = job.participants.get(job.owner);
        if (job.command && job.command.port !== ownerPort) { await finish(key, 'window'); continue; }
        // A running request can survive a user typing in the native input box.
        job.runningExpiry = job.lineIds ? latest.expires : Date.now() + 600000;
        await storage.set(key, { phase: 'running', expires: job.runningExpiry });
        if (!sameParticipants(job, await participatingWindows())) { await finish(key, 'window'); continue; }
        if (job.command) {
          const { record } = job.command;
          if (commands.get(record.token) !== job.command || record.expires <= Date.now()) {
            await finish(key, 'stale');
            continue;
          }
          commands.delete(record.token);
        }
        // Keep the lock even when the page drops its request. That can happen
        // while the owner is still finishing a write or verifying a rollback.
        job.dispatched = true;
        if (job.bulk) activeBulk = { key, port: ownerPort };
        try {
          await ownerPort.postMessage({ type: 'perform', key });
        } catch {
          // Delivery may have happened before the transport reported failure.
          // Revoke the request, but let completion or disconnect release the bulk lock.
          job.result ??= ports.get(job.owner) === ownerPort ? 'failed' : 'window';
          await finish(key, job.result);
        }
      }
    } finally { checking = false; }
  }
  const timer = setInterval(() => tick().catch(() => {}), 250);
  subscriptions.push({ dispose() { clearInterval(timer); } });
}
