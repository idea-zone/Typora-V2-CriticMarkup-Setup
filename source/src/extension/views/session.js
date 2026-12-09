import { indexDocumentSteps } from './review-index.js';
import { resolveAnchor } from './locate.js';
import { normalizeBlocks } from './snapshot.js';

const pause = () => new Promise(resolve => setTimeout(resolve, 0));

export function createReviewSession({ view, display, mapping, yieldWork = pause, clock = performance }) {
  let documentSession = 0;
  let revision = 0;
  let latest = null;
  let ready = null;
  let locateRequest = 0;

  function hide() {
    revision += 1;
    latest = null;
    ready = null;
    display.status('waiting');
  }

  async function receive(payload, indexOptions) {
    const started = clock.now();
    const nextRevision = ++revision;
    latest = null;
    ready = null;
    const switched = documentSession === 0 || payload?.switched === true;
    if (switched) documentSession += 1;
    display.status('indexing', switched);

    try {
      if (payload?.blocks === null) {
        display.status('no-document');
        return;
      }
      if (!Array.isArray(payload?.blocks)) throw new TypeError('Document blocks unavailable');
      const blocks = normalizeBlocks(payload.blocks, { allowMissingSource: true });
      const missing = blocks.filter(block => block.missingSource).length;
      if (missing && !blocks.some(block => block.source.length > 0)) {
        throw new TypeError('No readable document source');
      }
      const snapshot = { documentSession, revision: nextRevision, blocks };
      latest = snapshot;
      const steps = indexDocumentSteps(snapshot, indexOptions);
      let deadline = clock.now() + 8;
      let yields = 0;
      for (let step = steps.next(); latest === snapshot; step = steps.next()) {
        if (step.done) {
          const index = step.value;
          if (missing) index.missingSource = missing;
          ready = new Map(index.items.map(item => [item.id, item]));
          const indexMilliseconds = Math.round(clock.now() - started);
          display.index(index, switched, snapshot);
          const counts = Object.create(null);
          for (const { code } of index.diagnostics) counts[code] = (counts[code] ?? 0) + 1;
          const metrics = {
            blocks: blocks.length, items: index.items.length, diagnostics: counts, yields,
            milliseconds: Math.round(clock.now() - started),
          };
          display.timing?.({ ...metrics, revision: nextRevision, indexMilliseconds });
          view.log?.('review-index', metrics);
          return;
        }
        if (clock.now() >= deadline) {
          yields += 1;
          await yieldWork();
          if (latest !== snapshot) return;
          deadline = clock.now() + 8;
        }
      }
    } catch {
      if (nextRevision !== revision) return;
      latest = null;
      ready = null;
      display.status('unavailable');
      view.log?.('review-source-unavailable');
    }
  }

  async function locate(id, reply) {
    const snapshot = latest;
    const item = ready?.get(id);
    const request = ++locateRequest;
    const current = () => snapshot === latest && request === locateRequest;
    if (!snapshot || !item || (reply && !item.comments.includes(reply))) {
      display.location('unavailable');
      return;
    }
    if (!mapping?.confirmCurrent || typeof view?.reveal !== 'function') {
      display.location('unsupported');
      return;
    }
    try {
      let anchor = item.anchor;
      if (reply) {
        const { blockId, start, end } = reply.range;
        const source = snapshot.blocks.find(block => block.blockId === blockId)?.source;
        anchor = { ...anchor, range: reply.range, expectedText: source?.slice(start, end) };
      }
      const result = resolveAnchor(anchor, snapshot, mapping);
      if (result.kind === 'unavailable' || await mapping.confirmCurrent(snapshot, anchor, current) !== true) {
        if (current()) display.location('unavailable');
        return;
      }
      if (!current()) return;
      const { kind, blockId, from } = result;
      if (kind === 'exact' && mapping.confirmCaret) {
        let acknowledged;
        try { acknowledged = await view.reveal({ blockId, from, to: from }); }
        catch { acknowledged = false; }
        if (!current()) return;
        if (acknowledged !== false) {
          // Some builds do not return a value from reveal. Check the editor's selection.
          const caret = await mapping.confirmCaret(snapshot, anchor, current);
          if (!current()) return;
          if (caret !== 'caret-mismatch' && caret !== 'unsupported') {
            display.location(caret === 'caret-located' ? 'exact' : 'unavailable');
            return;
          }
        }
      }
      const acknowledged = await view.reveal({ blockId });
      if (current()) display.location(acknowledged === false ? 'unavailable' : 'block');
    } catch {
      if (current()) display.location('unavailable');
      view.log?.('review-reveal-error');
    }
  }

  return { receive, locate, hide };
}
