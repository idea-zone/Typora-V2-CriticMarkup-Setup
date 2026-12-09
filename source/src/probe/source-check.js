import { fixtureCases, fixtureFromHeading } from './diagnostics/cases.js';
import { checkProbeStorage } from './storage-check.js';

const storageMessages = {
  seeded: '合成备份写入后逐字段复读一致。',
  verified: '已存在的合成备份逐字段一致。',
  cleared: '合成备份删除后回读为空。',
  absent: '未找到合成备份。',
  'already-seeded': '合成备份已存在，请使用复读命令。',
  mismatch: '现有记录与合成备份不一致，记录已保留。',
  'remove-unverified': '删除后仍能读取合成备份。',
  'write-unverified': '写入后未能逐字段核对合成备份。',
  unavailable: '存储调用不可用或失败。',
};

const selectionFixtures = new Set([
  '# CriticMarkup selection probe\n\nselection-only-40b1',
  '# CriticMarkup Unicode selection probe\n\n中🌱e\u0301尾',
  '# CriticMarkup table selection probe\n\n| Left | Right |\n| --- | --- |\n| cell-left-118 | cell-right-118 |',
]);

function checkSelectionPreflight(captureSelection, blocks, selection) {
  if (!captureSelection) return {};
  try {
    captureSelection(blocks, selection, 'addition');
    return { preflight: 'accepted' };
  } catch (error) {
    const code = error.message;
    return { preflight: ['cross', 'excluded', 'nested', 'stale', 'select'].includes(code) ? code : 'unexpected' };
  }
}

export async function checkProbeSelection(api, captureSelection) {
  try {
    const markdown = await api.editor.getMarkdown();
    if (typeof markdown !== 'string') return 'fixture-mismatch';
    const source = markdown.replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (!selectionFixtures.has(source)) return 'fixture-mismatch';
    const tableFixture = source.startsWith('# CriticMarkup table selection probe\n');
    const selection = await api.editor.getSelection();
    if (selection == null) return 'no-selection';
    const { anchor, focus } = selection;
    if (![anchor, focus].every(point => typeof point?.blockId === 'string' && Number.isSafeInteger(point.offset))) return 'unrecognized-shape';
    if (anchor.blockId !== focus.blockId) {
      if (!tableFixture) return 'cross-block';
      const blocks = await api.document.getBlocks();
      const endpoint = ({ blockId }) => {
        const block = blocks.find(item => item.id === blockId);
        if (!block) return 'unknown';
        if (block.type !== 'table_cell') return 'other';
        if (block.text === 'cell-left-118') return 'left-cell';
        if (block.text === 'cell-right-118') return 'right-cell';
        return 'other-cell';
      };
      return { code: 'cross-block', anchorKind: endpoint(anchor), focusKind: endpoint(focus),
        ...checkSelectionPreflight(captureSelection, blocks, selection) };
    }
    if (anchor.offset === focus.offset) return 'collapsed';
    const blocks = await api.document.getBlocks();
    const block = blocks.find(item => item.id === anchor.blockId);
    const start = Math.min(anchor.offset, focus.offset);
    const end = Math.max(anchor.offset, focus.offset);
    if (typeof block?.text !== 'string' || start < 0 || end > block.text.length) return 'unverified-range';
    if (block.text.slice(start, end) !== selection.markdown) return 'markdown-mismatch';
    const result = { code: 'exact', direction: anchor.offset < focus.offset ? 'forward' : 'reverse', length: end - start };
    if (tableFixture) {
      result.blockKind = block.type === 'table_cell' ? 'table-cell' : 'other';
      Object.assign(result, checkSelectionPreflight(captureSelection, blocks, selection));
    }
    return result;
  } catch { return 'unavailable'; }
}

export function activate({ subscriptions }) {
  subscriptions.push(typora.commands.register('check-selection', async () => {
    const { captureSelection } = await import('./review-check/edit.js');
    const result = await checkProbeSelection(typora, captureSelection);
    const receipt = typeof result === 'string' ? { code: result } : result;
    await typora.storage.set('probe-selection-receipt-v1', { ...receipt, recordedAt: new Date().toISOString() });
  }));
  let storageBusy = false;
  for (const [prefix, receiptKey, single] of [
    ['storage', 'probe-bulk-receipt-v1', false],
    ['storage-persist', 'probe-persist-receipt-v1', true],
  ]) for (const action of ['seed', 'verify', 'clear']) {
    subscriptions.push(typora.commands.register(`${prefix}-${action}`, async () => {
      if (storageBusy) return;
      storageBusy = true;
      try {
        const result = await checkProbeStorage(typora.storage, action, single);
        try {
          await typora.storage.set(receiptKey, {
            action, code: result.code, bytes: result.bytes ?? 0, count: result.count ?? 0,
            phase: result.phase ?? null, slot: result.slot ?? 0, category: result.category ?? null, recordedAt: new Date().toISOString(),
          });
        } catch { /* the toast remains available if the receipt cannot be stored */ }
        const size = result.bytes ? ` ${result.bytes} UTF-8 字节（JSON）。` : '';
        await typora.ui.toast(`[${result.code}] ${storageMessages[result.code]}${size}`);
      } finally { storageBusy = false; }
    }));
  }
  subscriptions.push(typora.commands.register('check-markdown', async () => {
    try {
      const markdown = await typora.editor.getMarkdown();
      const heading = markdown.split(/\r?\n/u, 1)[0];
      const cases = fixtureCases(fixtureFromHeading(heading));
      if (!cases.length) {
        await typora.ui.toast('请打开 CriticMarkup 专用夹具后再核对 Worker 源码。');
        return;
      }
      const required = cases.filter(item => !item.optional);
      const missing = required.filter(({ source }) => !markdown.includes(source)).map(({ label }) => label);
      const suffix = missing.length ? ' · 缺少 ' + missing.join('、') : '';
      await typora.ui.toast('Worker 源码保留 ' + (required.length - missing.length) + '/' + required.length + suffix);
    } catch {
      await typora.ui.toast('Worker 全文读取不可用。');
    }
  }));
}
