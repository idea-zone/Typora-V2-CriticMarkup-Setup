import { indexDocument } from '../review-check/review-index.js';
import { normalizeBlocks } from '../review-check/snapshot.js';
import { fixtureMatches, summarizeIndex } from './cases.js';

const sdk = window.typora?.view;
const status = document.getElementById('status');
const summary = document.getElementById('summary');
const fixtureStatus = document.getElementById('fixture-status');
const fixturePanel = document.getElementById('fixture');
const targets = document.getElementById('targets');
const result = document.getElementById('result');
const stale = document.getElementById('stale');
const staleRange = document.getElementById('stale-range');
const schedule = document.getElementById('schedule');
const trace = document.getElementById('trace');
const bridge = document.getElementById('bridge');
const labels = {
  addition: '新增', deletion: '删除', substitution: '替换', highlight: '高亮', comment: '评论',
  native: '原生', 'rc-pipe': '管道', 'named-attributes': '命名属性', footnote: '脚注',
};
let revision = 0;
let documentSession = 0;
let activeFixture = null;
let saved = null;
let fixtureBlocks = [];
let pendingTimer;
let requestNumber = 0;
const events = [];
const staleButtons = [stale, staleRange, schedule];

function setSaved(target) {
  saved = target;
  for (const button of staleButtons) button.disabled = !saved;
}

function anchorState(target = saved) {
  if (!target) return '尚未保留目标';
  if (target.documentSession !== documentSession) return '活动文档已变更';
  const block = fixtureBlocks.find(({ blockId }) => blockId === target.range.blockId);
  if (!block) return '旧块已不存在';
  return block.source.slice(target.range.from, target.range.to) === target.expectedText
    ? '旧片段在原范围' : '旧块仍在，原范围内容已变更';
}

function record(message) {
  events.push(Math.round(performance.now()) + ' 毫秒 · ' + message);
  if (events.length > 10) events.shift();
  trace.textContent = events.join('\n');
}

function appendButton(label, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', handler);
  targets.append(button);
}

function counts(values) {
  return Object.entries(values).map(([key, count]) => (labels[key] ?? key) + ' ' + count).join(' · ');
}

async function reveal(label, range, current = revision) {
  const request = ++requestNumber;
  record('请求 ' + request + ' · 快照 ' + revision + ' · ' + label);
  try {
    const response = await sdk.reveal(range);
    if (activeFixture) record('回执 ' + request + ' · ' + String(response) + ' · 快照 ' + revision);
    if (current === revision) {
      result.textContent = label + ' · ' + (response === true ? '返回 true' : response === false ? '返回 false' : '已响应，请核对编辑器选区');
    }
  } catch {
    if (activeFixture) record('请求 ' + request + ' 失败 · 快照 ' + revision);
    if (current === revision) result.textContent = label + ' · 宿主调用失败';
  }
}

function showFixture(checks, canReveal = true) {
  fixtureStatus.textContent = checks.map(({ label, optional, matches }) => {
    if (!matches.length) return label + ' · ' + (optional ? '等待编辑' : '未保留预期片段');
    const spans = matches.map(({ kind, from, to }) => kind + ' [' + from + ', ' + to + ')');
    return label + ' · ' + spans.join(' / ');
  }).join('\n');
  if (!canReveal) return;
  const snapshotRevision = revision;
  for (const { label, targets: ranges } of checks) {
    if (ranges.length !== 1) continue;
    const range = ranges[0];
    for (const exact of [false, true]) {
      const name = label + (exact ? ' 范围' : ' 块');
      appendButton(name, () => {
        if (snapshotRevision === revision) void reveal(name, exact ? range : { blockId: range.blockId });
      });
    }
    if (label === '段落一') {
      appendButton('保留段落一目标', () => {
        if (snapshotRevision !== revision) return;
        const block = fixtureBlocks.find(({ blockId }) => blockId === range.blockId);
        setSaved({ range, revision, documentSession, expectedText: block.source.slice(range.from, range.to) });
        record('保留快照 ' + revision + ' 的段落一目标');
      });
    }
  }
}

function describeShape(raw) {
  const seen = new Set();
  const problems = [];
  for (let offset = 0; offset < raw.length; offset += 1) {
    const block = raw[offset];
    const kind = typeof block?.type === 'string' ? block.type : '未知类型';
    const { id, text } = block ?? {};
    const label = '#' + (offset + 1) + ' ' + kind + ' · ';
    if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || id === '') {
      problems.push(label + 'ID ' + (id === '' ? '为空' : typeof id));
    } else if (seen.has(id)) {
      problems.push(label + 'ID 重复');
    }
    if (typeof text !== 'string') problems.push(label + 'text ' + typeof text);
    seen.add(id);
  }
  return problems;
}

function receive(payload) {
  revision += 1;
  if (documentSession === 0 || payload?.switched) documentSession += 1;
  targets.replaceChildren();
  result.textContent = '';
  summary.textContent = '';
  fixtureStatus.textContent = '';
  fixturePanel.hidden = true;
  activeFixture = null;
  fixtureBlocks = [];

  if (payload?.blocks == null) {
    status.textContent = payload?.blocks === null ? '没有打开的文档' : '文档快照不可用';
    setSaved(null);
    return;
  }
  try {
    const started = performance.now();
    const blocks = normalizeBlocks(payload.blocks);
    const index = indexDocument({ documentSession, revision, blocks });
    const { items, formats, diagnostics } = summarizeIndex(index);
    const { fixture, checks } = fixtureMatches(blocks);
    const milliseconds = Math.round(performance.now() - started);
    status.textContent = '快照 ' + revision + ' · ' + (payload.switched ? '切换' : '更新') +
      ' · ' + blocks.length + ' 个块 · ' + milliseconds + ' 毫秒';
    summary.textContent = ['当前快照检出', counts(items), '评论来源 ' + counts(formats),
      '解析诊断 ' + (counts(diagnostics) || '0')].join('\n');
    if (fixture) {
      activeFixture = fixture;
      fixtureBlocks = blocks;
      fixturePanel.hidden = false;
      bridge.disabled = false;
      record((payload.switched ? '切换' : '更新') + '快照 ' + revision + ' · ' + anchorState());
      showFixture(checks);
    } else {
      setSaved(null);
      clearTimeout(pendingTimer);
      events.length = 0;
      trace.textContent = '';
    }
  } catch {
    status.textContent = '文档块格式无法解析';
    setSaved(null);
    if (!Array.isArray(payload.blocks)) return;
    const shape = describeShape(payload.blocks);
    summary.textContent = shape.slice(0, 16).join('\n') || '块格式检查通过，解析阶段出错';
    const available = payload.blocks.flatMap((block, offset) => typeof block?.text === 'string' ? [{
      blockId: offset, kind: block.type, source: block.text,
    }] : []);
    const { fixture, checks } = fixtureMatches(available);
    if (fixture) {
      fixturePanel.hidden = false;
      bridge.disabled = true;
      showFixture(checks, false);
    }
  }
}

if (sdk?.onDocument) {
  function trySaved(target, exact) {
    if (!target || !activeFixture) return;
    const label = (exact ? '保留的范围' : '保留的块') + ' · 快照 ' + target.revision + ' → ' + revision + ' · ' + anchorState(target);
    void reveal(label, exact ? target.range : { blockId: target.range.blockId });
  }
  stale.addEventListener('click', () => trySaved(saved, false));
  staleRange.addEventListener('click', () => trySaved(saved, true));
  schedule.addEventListener('click', () => {
    const target = saved;
    clearTimeout(pendingTimer);
    record('已预约 5 秒后的旧范围请求');
    pendingTimer = setTimeout(() => trySaved(target, true), 5000);
  });
  window.addEventListener('pagehide', () => clearTimeout(pendingTimer), { once: true });
  bridge.addEventListener('click', async () => {
    if (!activeFixture) return;
    const current = revision;
    try {
      const response = await sdk.postMessage({ type: 'criticmarkup-probe.ping' });
      if (revision === current) result.textContent = response === false ? '详情页消息被宿主拒绝' : '消息调用已返回，尚需确认 Worker 接收';
    } catch {
      if (revision === current) result.textContent = '详情页消息不可用';
    }
  });
  sdk.onDocument(receive);
} else {
  status.textContent = 'View SDK 不可用';
}
