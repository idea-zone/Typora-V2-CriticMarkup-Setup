import assert from 'node:assert/strict';
import test from 'node:test';
import { activate, CAPABILITIES, registerApprovedCommands } from '../src/extension/main.js';
import { commandPermitted, commandGate } from '../src/extension/views/commands.js';
import { uniqueOwner } from '../src/extension/background.js';

test('closed capabilities register only refresh', () => {
  const registered = new Map();
  const ids = registerApprovedCommands(CAPABILITIES, (id, handler) => registered.set(id, handler));
  assert.deepEqual([...registered.keys()], ['refresh-review-panel']);
  assert.deepEqual(ids, [...registered.keys()]);
});

test('a command handler rechecks its gate on invocation', async () => {
  const capabilities = { ...CAPABILITIES, 'G-WRITE': 'available' };
  const registered = new Map();
  registerApprovedCommands(capabilities, (id, handler) => registered.set(id, handler), {
    'mark-addition': () => assert.fail('Handler invoked after capability revocation'),
  });
  capabilities['G-WRITE'] = 'unknown';
  assert.equal(await registered.get('mark-addition')(), 'unsupported');
});

test('open gate invokes the real handler', async () => {
  let called = false;
  const registered = new Map();
  registerApprovedCommands({ ...CAPABILITIES, 'G-WRITE': 'available' },
    (id, handler) => registered.set(id, handler),
    { 'mark-addition': () => { called = true; return 'done'; } });
  assert.equal(await registered.get('mark-addition')(), 'done');
  assert.equal(called, true);
});

test('commandGate + commandPermitted match the catalog', () => {
  assert.equal(commandGate('accept-all-changes'), 'G-BULK');
  assert.equal(commandGate('mark-addition'), 'G-WRITE');
  assert.equal(commandGate('refresh-review-panel'), 'none');
  assert.equal(commandGate('not-a-command'), null);
  assert.equal(commandPermitted('refresh-review-panel', {}), true);
  assert.equal(commandPermitted('toggle-accepted-view', {}), false);
  assert.equal(commandPermitted('mark-addition', {}), false);
  assert.equal(commandPermitted('mark-addition', { 'G-WRITE': 'available' }), true);
  assert.equal(commandPermitted('accept-all-changes', { 'G-WRITE': 'available' }), false);
  assert.equal(commandPermitted('not-a-command', { 'G-WRITE': 'available' }), false);
});

test('command handoff agrees with the Broker vote and the originating Worker grants it once', async () => {
  const store = new Map();
  const previous = globalThis.typora;
  const subscriptions = [];
  async function start(text) {
    const sent = [];
    const commands = new Map();
    let receive;
    let disconnect;
    let afterRead;
    const worker = {
      document: { getBlocks: async () => [{ id: 'same-id', type: 'paragraph', text }] },
      storage: {
        async get(key) {
          const record = store.get(key);
          afterRead?.(key);
          return record;
        },
        set: (key, record) => store.set(key, record),
      },
      commands: { register: (id, handler) => { commands.set(id, handler); } },
      runtime: { connect: async () => ({
        onMessage: handler => { receive = handler; },
        onDisconnect: handler => { disconnect = handler; },
        postMessage: async event => {
          if (event.type === 'hello') await receive({ type: 'ready' });
          else sent.push(event);
        },
      }) },
    };
    globalThis.typora = worker;
    await activate({ subscriptions });
    return {
      async invoke() {
        globalThis.typora = worker;
        await commands.get('refresh-review-panel')();
        return sent.at(-1).record;
      },
      async message(event) {
        globalThis.typora = worker;
        await receive(event);
        return sent.at(-1);
      },
      changeSource(next) { text = next; },
      disconnectOnRead(key) { afterRead = readKey => { if (readKey === key) disconnect(); }; },
    };
  }
  try {
    const a = await start('甲');
    const b = await start('乙');
    const { first, hash, token, expires } = await a.invoke();
    const next = await a.invoke();
    assert.notEqual(next.token, token);
    const req = { first, hash, token, expires, action: 'command-owner' };
    const inspect = (worker, key) => worker.message({ type: 'inspect', key, req });
    const perform = async (worker, key) => {
      store.set(key, { phase: 'running', expires });
      return (await worker.message({ type: 'perform', key })).code;
    };
    const votes = async key => new Map([['a', (await inspect(a, key)).match], ['b', (await inspect(b, key)).match]]);
    assert.equal(uniqueOwner(['a', 'b'], await votes('first')), 'a');
    assert.equal(await perform(a, 'first'), 'command-ready');
    await a.message({ type: 'inspect', key: 'second', req: { ...next, action: 'command-owner' } });
    assert.equal(await perform(a, 'second'), 'command-ready');
    await inspect(a, 'replay');
    assert.equal(await perform(a, 'replay'), 'stale');
    b.changeSource('甲');
    assert.equal(uniqueOwner(['a', 'b'], await votes('matching')), null);
    assert.equal(await perform(b, 'matching'), 'stale');

    const fresh = await a.invoke();
    await a.message({ type: 'inspect', key: 'changed', req: { ...fresh, action: 'command-owner' } });
    a.changeSource('已编辑');
    assert.equal(await perform(a, 'changed'), 'stale');

    const disconnecting = await a.invoke();
    await a.message({ type: 'inspect', key: 'disconnect', req: { ...disconnecting, action: 'command-owner' } });
    a.disconnectOnRead('disconnect');
    assert.equal(await perform(a, 'disconnect'), 'stale');
    assert.equal(store.get('disconnect').phase, 'running');
  } finally {
    for (const subscription of subscriptions) subscription?.dispose?.();
    if (previous === undefined) delete globalThis.typora;
    else globalThis.typora = previous;
  }
});

test('never registers forbidden commands even when all capabilities open', () => {
  const capabilities = Object.fromEntries(Object.keys(CAPABILITIES).map(gate => [gate, 'available']));
  const ids = registerApprovedCommands(capabilities, () => {});
  assert.equal(ids.length, 11);
  assert.equal(ids.includes('toggle-review-panel'), false);
  for (const forbidden of ['reject-all-changes', 'render-visible', 'render-recovery']) {
    assert.equal(ids.includes(forbidden), false);
  }
});
