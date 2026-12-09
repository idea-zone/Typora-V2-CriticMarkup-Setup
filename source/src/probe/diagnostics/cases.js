const fixtureTitles = new Map([
  ['CriticMarkup V1 探针夹具', 'main'],
  ['CriticMarkup V1 第二份夹具', 'switch'],
]);

const mainCases = [
  { label: '新增', source: '{++新增甲++}' },
  { label: '删除', source: '{--删除乙--}' },
  { label: '替换', source: '{~~原文~>新文~~}' },
  { label: '高亮', source: '{==高亮==}' },
  { label: '原生评论', source: '{>>原生意见<<}' },
  { label: '管道评论', source: '{>>rc-1|张三|2026-11-18|ASK: 正文<<}' },
  { label: '命名属性', source: '{author="Ada" date="2026-11-18">>附注<<}' },
  { label: '表格转义', source: '{>>rc-2\\|李四\\|2026-11-18\\|ASK: 表格意见<<}', locate: true },
  { label: '脚注引用', source: '==锚点==[^probenote]' },
  { label: '脚注定义', source: '[^probenote]: 定义正文' },
  { label: '脚注续行', source: '    续行正文' },
  { label: '段落一', source: '😀 甲 {++重复++}', anchor: '{++重复++}', locate: true },
  { label: '段落二', source: '😀 乙 {++重复++}', anchor: '{++重复++}', locate: true },
  { label: '列表', source: '{++列表项++}', locate: true },
  { label: '未保存编辑', source: '{++未保存更新++}', optional: true },
];

export function fixtureFromHeading(text) {
  return fixtureTitles.get(text.trim().replace(/^#{1,6}\s+/u, '').replace(/\s+#+$/u, ''));
}

export function fixtureCases(fixture) {
  if (fixture === 'main') return mainCases;
  if (fixture === 'switch') return [{ label: '第二份夹具', source: '{++第二个文档++}', locate: true }];
  return [];
}

export function fixtureMatches(blocks) {
  const heading = blocks.find(block => block.kind === 'heading');
  const fixture = heading && fixtureFromHeading(heading.source);
  const parents = new Map(blocks.map(block => [block.blockId, block.parent]));
  const checks = fixtureCases(fixture).map(({ label, source, optional, locate, anchor = source }) => {
    const matches = [];
    for (const block of blocks) {
      for (let offset = block.source.indexOf(source); offset >= 0; offset = block.source.indexOf(source, offset + source.length)) {
        matches.push({ kind: block.kind, blockId: block.blockId, from: offset, to: offset + source.length });
      }
    }
    const parentIds = new Set(matches.map(match => parents.get(match.blockId)));
    const anchorOffset = source.indexOf(anchor);
    const targets = locate ? matches.filter(match => !parentIds.has(match.blockId)).map(match => ({
      blockId: match.blockId, from: match.from + anchorOffset, to: match.from + anchorOffset + anchor.length,
    })) : [];
    return { label, optional: Boolean(optional), matches, targets };
  });
  return { fixture, checks };
}

export function summarizeIndex(index) {
  const items = { addition: 0, deletion: 0, substitution: 0, highlight: 0, comment: 0 };
  const formats = { native: 0, 'rc-pipe': 0, 'named-attributes': 0, footnote: 0 };
  const diagnostics = {};
  for (const item of index.items) {
    items[item.kind] += 1;
    for (const { format } of item.comments) formats[format] += 1;
  }
  for (const { code } of index.diagnostics) diagnostics[code] = (diagnostics[code] ?? 0) + 1;
  return { items, formats, diagnostics };
}
