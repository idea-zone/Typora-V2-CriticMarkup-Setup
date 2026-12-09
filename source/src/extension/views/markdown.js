const excludedTypes = new Set([
  'code', 'code_block', 'fence', 'fences', 'indented_code', 'html_block',
  'def_link', 'def_footnote', 'footnote_definition', 'math_block', 'meta_block',
  'hr', 'toc', 'page_break',
]);
const containers = new Set([
  'blockquote', 'custom_container', 'list', 'list_item', 'table', 'table_row', 'table_cell',
]);
const definitions = new Set(['def_footnote', 'footnote_definition']);

export function isTableBlock(kind) {
  return kind === 'table_cell' || kind === 'table_row' || kind === 'table';
}

export function isEscaped(source, offset) {
  let cursor = offset;
  while (cursor > 0 && source[cursor - 1] === '\\') cursor -= 1;
  return (offset - cursor) % 2 === 1;
}

export function selectBlocks(blocks) {
  const byId = new Map(blocks.map(block => [block.blockId, block]));
  const covered = new Set();
  const excluded = new Set();
  for (const block of blocks) {
    let parent = block.parent;
    const visited = new Set([block.blockId]);
    while (parent != null && !visited.has(parent)) {
      visited.add(parent);
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      if (excludedTypes.has(ancestor.kind)) excluded.add(block.blockId);
      if (containers.has(ancestor.kind) && block.source.length > 0) covered.add(parent);
      parent = ancestor.parent;
    }
  }
  return blocks.filter(block => !covered.has(block.blockId) && !excluded.has(block.blockId));
}

// Only report offsets that are identical in the earliest and latest ordered
// alignments. This disambiguates repeated blocks without searching for markers
// independently of their block (which could match text inside code).
export function uniqueBlockOffsets(markdown, blocks) {
  const earliest = new Map();
  let cursor = 0;
  for (const { blockId, source } of blocks) {
    if (!source) continue;
    const offset = markdown.indexOf(source, cursor);
    if (offset < 0) return new Map();
    earliest.set(blockId, offset);
    cursor = offset + source.length;
  }

  const offsets = new Map();
  cursor = markdown.length;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const { blockId, source } = blocks[i];
    if (!source) continue;
    const offset = markdown.lastIndexOf(source, cursor - source.length);
    if (offset === earliest.get(blockId)) offsets.set(blockId, offset);
    cursor = offset;
  }
  return offsets;
}

export function footnoteDefinition(block) {
  if (excludedTypes.has(block.kind) && !definitions.has(block.kind)) return null;
  const header = /^ {0,3}\[\^([^\]\r\n]+)\]:[ \t]*([^\r\n]*)/u.exec(block.source);
  if (!header) return null;

  const body = [header[2]];
  let emptyLines = 0;
  for (const line of block.source.slice(header[0].length).split(/\r\n|\r|\n/u).slice(1)) {
    if (/^[ \t]*$/u.test(line)) {
      emptyLines += 1;
      continue;
    }
    const continuation = /^(?: {0,3}\t| {4})(.*)$/u.exec(line);
    if (!continuation) break;
    while (emptyLines > 0) {
      body.push('');
      emptyLines -= 1;
    }
    body.push(continuation[1]);
  }
  if (body[0] === '') body.shift();
  return { label: header[1], body: body.join('\n') };
}

function splitRow(source, start, end, ranges) {
  let cell = start;
  for (let offset = start; offset < end; offset += 1) {
    if (source[offset] !== '|' || isEscaped(source, offset)) continue;
    if (offset > cell) ranges.push([cell, offset]);
    cell = offset + 1;
  }
  if (end > cell) ranges.push([cell, end]);
}

export function scanRanges(block) {
  const { kind, source } = block;
  if (excludedTypes.has(kind) || !source.length) return [];
  if (kind !== 'table' && kind !== 'table_row') return [[0, source.length]];

  const ranges = [];
  const lineBreak = /\r\n|\r|\n/gu;
  let start = 0;
  for (const match of source.matchAll(lineBreak)) {
    splitRow(source, start, match.index, ranges);
    start = match.index + match[0].length;
  }
  splitRow(source, start, source.length, ranges);
  return ranges;
}

function codeRunEnds(source, start, end) {
  const ends = new Map();
  const nextRun = new Map();
  for (let offset = end - 1; offset >= start; offset -= 1) {
    if (source.charCodeAt(offset) !== 96) continue;
    const runEnd = offset + 1;
    while (offset > start && source.charCodeAt(offset - 1) === 96) offset -= 1;
    const length = runEnd - offset;
    if (nextRun.has(length)) ends.set(offset, nextRun.get(length));
    nextRun.set(length, runEnd);
    // An escaped first backtick leaves the rest of its opening run active.
    if (length > 1 && isEscaped(source, offset) && nextRun.has(length - 1)) {
      ends.set(offset + 1, nextRun.get(length - 1));
    }
  }
  return ends;
}

function linkDestinationEnd(source, start, end) {
  // A destination can contain balanced parentheses, escaped delimiters and a quoted title.
  let depth = 1;
  let quote = '';
  for (let offset = start + 1; offset < end; offset += 1) {
    const character = source[offset];
    if (isEscaped(source, offset)) continue;
    if (quote) {
      if (character === quote) quote = '';
    } else if ((character === '"' || character === "'") && /\s/u.test(source[offset - 1])) {
      quote = character;
    } else if (character === '<' && (offset === start + 1 || /\s/u.test(source[offset - 1]))) {
      quote = '>';
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth === 0) return offset + 1;
    } else if (character === '\n' || character === '\r') {
      return start;
    }
  }
  return start;
}

export function inlineExclusions(source, start, end) {
  const exclusions = [];
  const codeEnds = codeRunEnds(source, start, end);
  const openBrackets = [];
  const bounded = source.slice(start, end);
  const autolink = /<(?:[A-Za-z][A-Za-z\d+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/gyu;
  for (let offset = start; offset < end; offset += 1) {
    const character = source[offset];
    if (character !== '<' && character !== '[' && character !== ']' && character.charCodeAt(0) !== 96) continue;
    if (isEscaped(source, offset)) continue;

    let after = offset;
    if (source.startsWith('<!--', offset)) {
      const closing = bounded.indexOf('-->', offset - start + 4);
      after = closing < 0 ? end : start + closing + 3;
    } else if (character === '<') {
      autolink.lastIndex = offset - start;
      if (autolink.test(bounded)) after = start + autolink.lastIndex;
    } else if (character.charCodeAt(0) === 96) {
      after = codeEnds.get(offset) ?? offset;
      if (after === offset) {
        while (offset + 1 < end && source.charCodeAt(offset + 1) === 96) offset += 1;
      }
    } else if (character === '[') {
      openBrackets.push(offset);
    } else if (openBrackets.length) {
      openBrackets.pop();
      const destination = offset + 1;
      if (source[destination] === '(') {
        const targetEnd = linkDestinationEnd(source, destination, end);
        if (targetEnd > destination) after = targetEnd;
      } else if (source[destination] === '[' && source[destination + 1] !== '^') {
        const closing = bounded.indexOf(']', destination - start + 1);
        if (closing >= 0) after = start + closing + 1;
      }
      if (after > destination) offset = destination;
    }
    if (after > offset) {
      exclusions.push([offset, after]);
      offset = after - 1;
    }
  }
  return exclusions;
}
