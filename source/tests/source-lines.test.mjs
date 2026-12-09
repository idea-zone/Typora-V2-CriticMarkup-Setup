import assert from 'node:assert/strict';
import test from 'node:test';
import { activate as activateBroker } from '../src/extension/background.js';
import { inspect, readSourceLines } from '../src/extension/main.js';
import { mapSourceLines, sourceLineForAnchor, SOURCE_LINES_ACTION } from '../src/extension/views/source-lines.js';
import { requestSourceLines, prefix } from '../src/extension/views/requests.js';
import { normalizeBlocks, snapshotDigest } from '../src/extension/views/snapshot.js';

const paragraph = (id, text) => ({ id, type: 'paragraph', text });
const mark = '{++review++}';
const blocks = [paragraph('p', `Paragraph\n${mark}`)];
const snapshot = { documentSession: 1, revision: 1, blocks: normalizeBlocks(blocks) };

async function lineRequest() {
  return { first: 'p', action: SOURCE_LINES_ACTION, hash: await snapshotDigest(blocks), blockIds: ['p'] };
}

test('source lines honor ordered alignment, line endings, and the anchor offset', () => {
  const source = '\r\n# Start\r\n\rParagraph\r\n' + mark + '\r\n\r\nEnd';
  const lines = new Map(mapSourceLines(source,
    normalizeBlocks([{ id: 'h', type: 'heading', text: '# Start' }, ...blocks, paragraph('end', 'End')]),
    new Set(['p'])));
  assert.deepEqual([...lines], [['p', 4]]);
  const start = blocks[0].text.indexOf(mark);
  const anchor = { range: { blockId: 'p', start, end: start + mark.length }, expectedText: mark };
  assert.equal(sourceLineForAnchor(lines, snapshot.blocks[0], anchor), 5);
  assert.equal(sourceLineForAnchor(lines, snapshot.blocks[0], { ...anchor, expectedText: 'old source' }), undefined);
});

test('source lines omit ambiguous blocks and retain uniquely aligned neighbors', () => {
  const source = `${mark}\n\nLead\n\n${mark}\n\n${mark}\n\nTail`;
  const ambiguous = normalizeBlocks([paragraph(1, 'Lead'), paragraph(2, mark), paragraph(3, 'Tail')]);
  const ids = new Set([1, 2, 3]);
  assert.deepEqual(mapSourceLines(source, ambiguous, ids), [[1, 3], [3, 9]]);
  const separate = normalizeBlocks([paragraph(1, mark), paragraph(2, 'Lead'), paragraph(3, mark), paragraph(4, mark)]);
  assert.deepEqual(mapSourceLines(source, separate, new Set([1, 2, 3, 4])), [[1, 1], [2, 3], [3, 5], [4, 7]]);
  assert.deepEqual(mapSourceLines('Lead\nTail', ambiguous, ids), []);
});

test('worker votes on the complete snapshot and rechecks source and request before result', async () => {
  const req = await lineRequest();
  let currentBlocks = blocks;
  let markdown = ['\n' + blocks[0].text, '\n' + blocks[0].text];
  const api = { document: { getBlocks: async () => currentBlocks }, editor: { getMarkdown: async () => markdown.shift() } };
  assert.equal((await inspect(api, req)).code, SOURCE_LINES_ACTION);
  assert.deepEqual(await readSourceLines(api, req, async () => true), { code: SOURCE_LINES_ACTION, lines: [['p', 2]] });
  currentBlocks = [paragraph('p', 'same CID, edited content')];
  assert.equal(await inspect(api, req), null);
  assert.deepEqual(await readSourceLines(api, req, async () => true), { code: 'stale' });
  currentBlocks = blocks;
  markdown = [blocks[0].text, '\n' + blocks[0].text];
  assert.deepEqual(await readSourceLines(api, req, async () => true), { code: 'stale' });
  let blockReads = 0;
  const editedDuringRead = { ...api, document: { getBlocks: async () => ++blockReads === 1
    ? blocks : [paragraph('p', 'edited during Markdown read')] } };
  markdown = [blocks[0].text];
  assert.deepEqual(await readSourceLines(editedDuringRead, req, async () => true), { code: 'stale' });
  markdown = [blocks[0].text, blocks[0].text];
  let checks = 0;
  assert.deepEqual(await readSourceLines(api, req, async () => ++checks < 4), { code: 'stale' });
  assert.deepEqual(await readSourceLines({ document: api.document }, req, async () => true), { code: 'unsupported' });
});

test('panel discards line values when the requesting revision changes', async () => {
  let current = true;
  const writes = [];
  const view = {
    postMessage: async () => {},
    storage: {
      set: async (_, value) => writes.push(value),
      get: async () => {
        current = false;
        return { phase: 'result', code: SOURCE_LINES_ACTION, lines: [['p', 2]], expires: Date.now() + 1000 };
      },
      remove: async () => {},
    },
  };
  assert.deepEqual(await requestSourceLines(view, snapshot, () => current), new Map());
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0]).sort(), ['action', 'blockIds', 'expires', 'first', 'hash', 'phase']);
});

test('source-lines mailbox requires a unique current owner and stores numeric results only', async t => {
  const store = new Map();
  const writes = [];
  const dispatches = [];
  const subscriptions = [];
  let connect;
  let tick;
  let matching = ['owner'];
  let malicious = false;
  let disconnectAfterRead = false;
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; });
  const previous = globalThis.typora;
  t.after(() => {
    globalThis.typora = previous;
    for (const subscription of subscriptions) subscription.dispose();
  });
  const storage = {
    keys: async () => [...store.keys()],
    get: async key => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
      if (key.startsWith(prefix)) writes.push(value);
    },
    remove: async key => store.delete(key),
  };
  globalThis.typora = { storage, runtime: {
    windows: async () => ['owner', 'other'],
    onConnect(handler) { connect = handler; return { dispose() {} }; },
  } };
  activateBroker({ subscriptions });
  for (const remote of ['owner', 'other']) {
    let receive;
    let disconnect;
    let captured;
    const api = {
      document: { getBlocks: async () => matching.includes(remote) ? blocks : [paragraph('p', 'different source')] },
      editor: { getMarkdown: async () => '\n' + blocks[0].text },
    };
    connect({ remote,
      onDisconnect(handler) { disconnect = handler; },
      onMessage(handler) { receive = handler; },
      async postMessage({ type, key, req }) {
        if (type === 'inspect') {
          captured = await inspect(api, req);
          receive({ type: 'vote', key, match: !!captured });
        } else if (type === 'perform') {
          dispatches.push(remote);
          const result = malicious ? { code: SOURCE_LINES_ACTION, lines: [['p', blocks[0].text]] }
            : await readSourceLines(api, captured.req, async () => store.get(key)?.phase === 'running');
          receive({ type: 'complete', key, ...result, markdown: blocks[0].text });
          if (disconnectAfterRead) disconnect();
        }
      },
    });
  }
  const view = { postMessage: async () => {}, storage: { ...storage, get: async key => {
    await tick();
    return storage.get(key);
  } } };
  assert.deepEqual([...await requestSourceLines(view, snapshot, () => true, ['p', blocks[0].text])], [['p', 2]]);
  assert.deepEqual(dispatches, ['owner']);
  assert.deepEqual(writes.find(value => value.phase === 'result').lines, [['p', 2]]);
  matching = ['owner', 'other'];
  assert.deepEqual(await requestSourceLines(view, snapshot, () => true), new Map());
  assert.deepEqual(dispatches, ['owner']);
  matching = ['owner'];
  malicious = true;
  assert.deepEqual(await requestSourceLines(view, snapshot, () => true), new Map());
  assert.equal(writes.at(-1).code, 'failed');
  assert.equal(JSON.stringify(writes).includes(mark), false);
  malicious = false;
  disconnectAfterRead = true;
  assert.deepEqual(await requestSourceLines(view, snapshot, () => true), new Map());
  assert.equal(writes.at(-1).code, 'window');
  assert.equal([...store.keys()].some(key => key.startsWith(prefix)), false);
});
