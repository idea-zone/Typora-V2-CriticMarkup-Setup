import { digest } from './requests.js';

export function snapshotDigest(blocks) {
  return digest(JSON.stringify(normalizeBlocks(blocks)));
}

const structuralContainers = new Set(['table', 'table_row', 'list', 'list_item']);

export function normalizeBlocks(blocks, { allowMissingSource = false } = {}) {
  const ids = new Set();
  const parents = new Set(blocks.map(block => block.parent));
  return blocks.map(({ id, type, text, parent }) => {
    const sourceInChildren = text === undefined && structuralContainers.has(type) && parents.has(id);
    const missingSource = allowMissingSource && text == null && !sourceInChildren;
    if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || id === '' ||
        ids.has(id) || typeof type !== 'string' || (typeof text !== 'string' && !sourceInChildren && !missingSource)) {
      throw new TypeError('Unsupported document block shape');
    }
    ids.add(id);
    const normalized = { blockId: id, kind: type, source: sourceInChildren || missingSource ? '' : text, parent };
    if (missingSource) normalized.missingSource = true;
    return normalized;
  });
}
