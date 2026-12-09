import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../src/extension/main.js';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeAuthor,
  normalizeType,
  writeSettings,
} from '../src/extension/views/settings.js';

test('loadSettings applies saved values at startup, not only on later change', () => {
  const saved = {
    commentAuthor: 'Alice',
    commentType: 'ASK',
    commentTime: false,
    acceptedViewEnabled: true,
    autoOpenPanel: true,
    experimentalWriteEnabled: true,
  };
  const snapshot = loadSettings(key => saved[key]);
  assert.equal(snapshot.commentAuthor, 'Alice');
  assert.equal(snapshot.commentType, 'ASK');
  assert.equal(snapshot.commentTime, false);
  assert.equal(Object.hasOwn(snapshot, 'acceptedViewEnabled'), false);
  assert.equal(snapshot.autoOpenPanel, true);
  assert.equal(snapshot.experimentalWriteEnabled, true);
  assert.deepEqual(snapshot.diagnostics, []);
  assert.ok(Object.isFrozen(snapshot));
});

test('Worker activation publishes write capabilities and ignores a saved preview setting', async () => {
  const published = new Map();
  const subscriptions = [];
  let receive;
  const port = {
    onMessage(handler) { receive = handler; return { dispose() {} }; },
    async postMessage({ type }) { if (type === 'hello') await receive({ type: 'ready' }); },
  };
  globalThis.typora = {
    runtime: { connect: async () => port },
    settings: { get: () => ({ acceptedViewEnabled: true, experimentalWriteEnabled: true }) },
    document: { getBlocks() {} },
    editor: { getSelection() {}, replaceRange() {} },
    storage: { async set(key, value) { published.set(key, value); } },
    commands: { register: () => ({ dispose() {} }) },
  };
  try {
    await activate({ subscriptions });
    assert.equal(published.has('review-accepted-view-setting'), false);
    const { capabilities } = published.get('review-capabilities');
    assert.equal(capabilities['G-WRITE'], 'available');
    assert.equal(capabilities['G-BULK'], 'unknown');

    delete globalThis.typora.editor.getSelection;
    await activate({ subscriptions });
    assert.equal(published.get('review-capabilities').capabilities['G-WRITE'], 'unknown');
  } finally {
    subscriptions.forEach(subscription => subscription?.dispose?.());
    delete globalThis.typora;
  }
});

test('missing settings fall back to defaults without diagnostics noise', () => {
  const snapshot = loadSettings(() => undefined);
  assert.equal(snapshot.commentAuthor, DEFAULT_SETTINGS.commentAuthor);
  assert.equal(snapshot.commentType, 'NOTE');
  assert.equal(snapshot.commentTime, true);
  assert.equal(snapshot.experimentalWriteEnabled, false);
  assert.deepEqual(snapshot.diagnostics, []);
});

test('blank or separator author is rejected and defaulted', () => {
  assert.equal(normalizeAuthor('   ').ok, false);
  assert.equal(normalizeAuthor('A|B').ok, false);
  assert.equal(normalizeAuthor('A\nB').ok, false);
  assert.deepEqual(normalizeAuthor('审阅人'), { author: '审阅人', ok: true });
  const snapshot = loadSettings({ commentAuthor: '   ' });
  assert.equal(snapshot.commentAuthor, '审阅人');
  assert.ok(snapshot.diagnostics.some(d => d.key === 'commentAuthor'));
});

test('invalid types fall back but safe custom tags pass', () => {
  assert.equal(normalizeType('ask').type, 'ASK');
  assert.equal(normalizeType('QUESTION').type, 'QUESTION');
  assert.equal(normalizeType('').ok, false);
  assert.equal(normalizeType('A:B').ok, false);
});

test('corrupt boolean settings are normalized with diagnostics', () => {
  const snapshot = loadSettings({ commentTime: 'yes', experimentalWriteEnabled: null });
  assert.equal(snapshot.commentTime, true);
  assert.equal(snapshot.experimentalWriteEnabled, false);
  assert.deepEqual(snapshot.diagnostics.map(d => d.key), ['commentTime', 'experimentalWriteEnabled']);
});

test('writeSettings exposes only comment markup inputs', () => {
  const snapshot = loadSettings({ commentAuthor: 'Alice', commentType: 'EDIT', commentTime: true, commentDateTimeFormat: 'yyyy-MM-dd HH:mm' });
  assert.deepEqual(writeSettings(snapshot), { commentAuthor: 'Alice', commentType: 'EDIT', commentTime: true, commentDateTimeFormat: 'yyyy-MM-dd HH:mm' });
});
