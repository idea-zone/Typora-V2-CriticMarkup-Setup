import { selectBlocks, uniqueBlockOffsets } from './markdown.js';

export const SOURCE_LINES_ACTION = 'source-lines';

export function sourceLineIds(ids) {
  if (!Array.isArray(ids)) return null;
  const unique = new Set();
  for (const id of ids) {
    if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id)) || unique.has(id)) return null;
    unique.add(id);
  }
  return unique;
}

export function verifiedLineMap(pairs, ids) {
  if (!Array.isArray(pairs) || pairs.length > ids.size) return null;
  const result = new Map();
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [id, line] = pair;
    if (!ids.has(id) || result.has(id) || !Number.isSafeInteger(line) || line < 1) return null;
    result.set(id, line);
  }
  return result;
}

export function mapSourceLines(markdown, blocks, ids) {
  if (blocks.some(block => block.missingSource)) return [];
  const source = markdown.replace(/\r\n?/gu, '\n');
  const selected = selectBlocks(blocks).map(block => ({ ...block, source: block.source.replace(/\r\n?/gu, '\n') }));
  const offsets = uniqueBlockOffsets(source, selected);
  const lines = [];
  let cursor = 0;
  let line = 1;
  for (const { blockId } of selected) {
    const offset = offsets.get(blockId);
    if (offset === undefined || !ids.has(blockId)) continue;
    while (cursor < offset) {
      if (source.charCodeAt(cursor) === 10) line += 1;
      cursor += 1;
    }
    lines.push([blockId, line]);
  }
  return lines;
}

export function sourceLineForAnchor(lines, block, anchor) {
  const range = anchor?.range;
  if (!block || !range || range.blockId !== block.blockId) return undefined;
  const first = lines.get(block.blockId);
  if (first === undefined || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      range.start < 0 || range.end <= range.start || range.end > block.source.length ||
      block.source.slice(range.start, range.end) !== anchor.expectedText) return undefined;
  const prefix = block.source.slice(0, range.start);
  return first + (prefix.match(/\r\n|\r|\n/gu)?.length ?? 0);
}
