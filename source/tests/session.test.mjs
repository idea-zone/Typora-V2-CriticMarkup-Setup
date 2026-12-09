import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewSession } from '../src/extension/views/session.js';

function payload(text, switched = false) {
  return { switched, blocks: [{ id: 'b1', type: 'paragraph', text }] };
}

function harness(mapping, scheduling) {
  const events = [];
  const calls = [];
  const logs = [];
  const session = createReviewSession({
    display: {
      status: (...args) => events.push(['status', ...args]),
      index: (...args) => events.push(['index', ...args]),
      location: result => events.push(['location', result]),
    },
    view: { reveal: target => { calls.push(target); return true; }, log: (...args) => logs.push(args) },
    mapping,
    ...scheduling,
  });
  return { session, events, calls, logs };
}

const verified = {
  mapRange: block => ({ blockId: block.blockId }),
  confirmCurrent: () => true,
};

test('F07 publishes only the latest indexing result and clears session state on switch', async () => {
  let unblock;
  let clock = 0;
  let calls = 0;
  const { session, events } = harness(verified, {
    clock: { now: () => (clock += 10) },
    yieldWork: () => calls++ === 0 ? new Promise(resolve => { unblock = resolve; }) : Promise.resolve(),
  });
  const first = session.receive(payload('{++old++}'));
  await session.receive(payload('{++new++}', true));
  unblock();
  await first;
  const snapshots = events.filter(([name]) => name === 'index');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][1].items[0].newText, 'new');
  assert.equal(snapshots[0][1].documentSession, 2);
  assert.equal(snapshots[0][2], true);
});

test('P02 keeps the final in-document edit when earlier index jobs resume out of order', async () => {
  const resume = [];
  let now = 0;
  let hold = true;
  const { session, events, logs } = harness(verified, {
    clock: { now: () => (now += 10) },
    yieldWork: () => hold ? new Promise(resolve => resume.push(resolve)) : Promise.resolve(),
  });
  const first = session.receive(payload('{++p02-old++}'));
  const second = session.receive(payload('{++p02-intermediate++}'));
  assert.equal(resume.length, 2);
  hold = false;
  await session.receive(payload('{++p02-final++}'));
  const published = events.at(-1);
  assert.equal(published[0], 'index');
  assert.equal(published[1].documentSession, 1);
  assert.equal(published[1].revision, 3);
  assert.deepEqual(published[1].items.map(item => item.newText), ['p02-final']);
  resume[1]();
  await second;
  resume[0]();
  await first;
  assert.deepEqual(events.filter(([name]) => name === 'index'), [published]);
  assert.equal(logs.filter(([name]) => name === 'review-index').length, 1);
  assert.ok(logs[0][1].yields > 0);
});

test('B03 rechecks the snapshot when an edit arrives during a freshness check', async () => {
  let confirm;
  const { session, events, calls } = harness({
    ...verified,
    confirmCurrent: () => new Promise(resolve => { confirm = resolve; }),
  });
  await session.receive(payload('{++old++}'));
  const id = events.at(-1)[1].items[0].id;
  const pending = session.locate(id);
  await session.receive(payload('{++edited++}'));
  confirm(true);
  await pending;
  assert.deepEqual(calls, []);
  await session.locate(id);
  assert.deepEqual(events.at(-1), ['location', 'unavailable']);
});

test('reply location verifies the reply range and ignores late confirmation after an edit', async () => {
  const confirmations = [];
  const { session, events, calls } = harness({
    ...verified,
    confirmCurrent: (_, anchor) => new Promise(resolve => confirmations.push({ anchor, resolve })),
  });
  const head = '{>>rc-a1b2c3|Ada||NOTE: 首条<<}';
  const rawReply = '{>>rc-a1b2c3|Ada||REPLY: 回复<<}';
  await session.receive(payload(head + rawReply));
  const { id, threads } = events.at(-1)[1].items[0];
  const reply = threads[0].replies[0];
  const first = session.locate(id, reply);
  assert.deepEqual(confirmations[0].anchor.range, { blockId: 'b1', start: head.length, end: head.length + rawReply.length });
  assert.equal(confirmations[0].anchor.expectedText, rawReply);
  confirmations[0].resolve(true);
  await first;
  assert.deepEqual(calls, [{ blockId: 'b1' }]);
  const pending = session.locate(id, reply);
  await session.receive(payload(head + rawReply.replace('回复', '新正文')));
  confirmations[1].resolve(true);
  await pending;
  const fresh = events.at(-1)[1].items[0];
  await session.locate(fresh.id, reply);
  assert.deepEqual(events.at(-1), ['location', 'unavailable']);
  assert.equal(confirmations.length, 2);
  assert.equal(calls.length, 1);
});

test('F07 reports block location only for a current snapshot with a verified mapping', async () => {
  const { session, events, calls } = harness(verified);
  await session.receive(payload('{++current++}'));
  const id = events.at(-1)[1].items[0].id;
  await session.locate(id);
  assert.deepEqual(calls, [{ blockId: 'b1' }]);
  assert.deepEqual(events.at(-1), ['location', 'block']);
  session.hide();
  assert.deepEqual(events.at(-1), ['status', 'waiting']);
  await session.locate(id);
  assert.deepEqual(events.at(-1), ['location', 'unavailable']);
  assert.equal(calls.length, 1);
});

test('B04 distinguishes empty and unavailable source, and emits only diagnostic counts', async () => {
  const { session, calls, events, logs } = harness();
  await session.receive({ blocks: null });
  assert.deepEqual(events.at(-1), ['status', 'no-document']);
  await session.receive({ blocks: [] });
  assert.equal(events.at(-1)[1].items.length, 0);
  await session.receive({ blocks: [{ id: 'b1', type: 'paragraph', text: null }] });
  assert.deepEqual(events.at(-1), ['status', 'unavailable']);
  await session.receive(payload('{>>rc-1|ASK: PRIVATE CONTENT<<}'));
  const [name, index] = events.at(-1);
  assert.equal(name, 'index');
  await session.locate(index.items[0].id);
  assert.deepEqual(calls, []);
  assert.deepEqual(events.at(-1), ['location', 'unsupported']);
  assert.equal(logs.at(-1)[1].diagnostics.INVALID_METADATA, 1);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|b1/u);
});

test('a source-less host block does not hide readable review cards or loosen write snapshots', async () => {
  const { session, events, calls } = harness(verified);
  const mixed = { blocks: [
    { id: 'p', type: 'paragraph', text: '{==中文审阅==}' },
    { id: 'f', type: 'def_footnote', text: null },
    { id: 'b', type: 'paragraph', parent: 'f', text: '{++excluded++}' },
  ] };
  await session.receive(mixed);
  const [name, index] = events.at(-1);
  assert.equal(name, 'index');
  assert.equal(index.missingSource, 1);
  assert.deepEqual(index.items.map(item => item.anchorText), ['中文审阅']);
  await session.locate(index.items[0].id);
  assert.deepEqual(calls, [{ blockId: 'p' }]);
  const { normalizeBlocks } = await import('../src/extension/views/snapshot.js');
  assert.throws(() => normalizeBlocks(mixed.blocks), /Unsupported document block shape/);
});

test('a host without reveal still indexes the document and explains a locate request', async () => {
  const { session, events } = harness(verified, { view: {} });
  await session.receive(payload('{>>visible<<}'));
  const [name, index] = events.at(-1);
  assert.equal(name, 'index');
  await session.locate(index.items[0].id);
  assert.deepEqual(events.at(-1), ['location', 'unsupported']);
});

test('stock reveal uses public fields and checks the caret before reporting exact location', async () => {
  for (const [caret, feedback] of [['caret-located', 'exact'], ['caret-mismatch', 'block'], ['stale', 'unavailable']]) {
    const { session, events, calls } = harness({
      ...verified,
      mapRange: () => ({ blockId: 'b1', from: 2, to: 9 }),
      confirmCaret: () => caret,
    }, { view: { reveal: target => { calls.push(target); } } });
    await session.receive(payload('前缀{++新++}'));
    const [, index] = events.at(-1);
    await session.locate(index.items[0].id);
    const expected = [{ blockId: 'b1', from: 2, to: 2 }];
    if (feedback === 'block') expected.push({ blockId: 'b1' });
    assert.deepEqual(calls, expected);
    assert.deepEqual(events.at(-1), ['location', feedback]);
  }
});

test('a host that rejects point ranges can still reveal the block', async () => {
  const { session, events, calls } = harness({
    ...verified,
    mapRange: () => ({ blockId: 'b1', from: 0, to: 7 }),
    confirmCaret: () => assert.fail('the host rejected the range'),
  }, { view: { reveal(target) {
    calls.push(target);
    if (target.from !== undefined) throw new Error('Range is unavailable');
  } } });
  await session.receive(payload('{++新++}'));
  await session.locate(events.at(-1)[1].items[0].id);
  assert.deepEqual(calls, [{ blockId: 'b1', from: 0, to: 0 }, { blockId: 'b1' }]);
  assert.deepEqual(events.at(-1), ['location', 'block']);
});

test('a page without a caret recheck reveals the verified block', async () => {
  const { session, events, calls } = harness({
    ...verified,
    mapRange: () => ({ blockId: 'b1', from: 0, to: 7 }),
  });
  await session.receive(payload('{++新++}'));
  const [, index] = events.at(-1);
  await session.locate(index.items[0].id);
  assert.deepEqual(calls, [{ blockId: 'b1' }]);
  assert.deepEqual(events.at(-1), ['location', 'block']);
});

test('reports elapsed times before rendering and after publishing the first batch', async () => {
  let elapsed = 0;
  const events = [];
  const session = createReviewSession({
    view: {},
    display: {
      status: () => {},
      index: () => {
        events.push('first batch');
        elapsed = 27;
      },
      timing: metrics => events.push(metrics),
    },
    clock: { now: () => elapsed },
  });
  await session.receive(payload('{++first++}'));
  assert.deepEqual(events, ['first batch', {
    blocks: 1, items: 1, diagnostics: Object.create(null), yields: 0,
    indexMilliseconds: 0, milliseconds: 27, revision: 1,
  }]);
});
