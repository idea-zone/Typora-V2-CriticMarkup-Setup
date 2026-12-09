import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { arch, cpus, release } from 'node:os';
import { indexDocument } from '../src/extension/views/review-index.js';

const target = 1024 * 1024;
// `--stress-threads` reuses one rc-ID across every repetition on purpose, so the
// index must emit thousands of cross-block THREAD_INVALID diagnostics. It guards
// the diagnostic-marking path against quadratic behaviour on hostile documents.
const stressThreads = process.argv.includes('--stress-threads');
const fence = String.fromCharCode(96).repeat(3);
const sample = [
  ['paragraph', '😀 校对 {++增++} {--删--} {~~旧~>新~~} {==锚点==}{>>原生意见<<}'],
  ['paragraph', '{>>rc-000042|Ada|2026-11-18|ASK: 补充说明<<} {author="Ada">>请核对<<}'],
  ['paragraph', '==结论==[^test] ' + '正文 Content '.repeat(16)],
  ['table', '| 字段 | 内容 |\n| --- | --- |\n| 校对 | {>>rc-000002\\|Ada\\|2026-11-18\\|ASK: 表格<<} |'],
  ['fences', [fence + 'md', '{++代码示例++}', fence].join('\n')],
];
const blocks = [{ blockId: 0, kind: 'def_footnote', source: '[^test]: 注释\n    补充依据' }];
let used = Buffer.byteLength(blocks[0].source + '\n\n');
let repetitions = 0;
const sampleBytes = sample.reduce((size, [, source]) => size + Buffer.byteLength(source + '\n\n'), 0);
while (used + sampleBytes <= target) {
  const id = (repetitions * 2).toString(16).padStart(6, '0');
  const next = stressThreads
    ? source => source
    : source => source.replaceAll('rc-000002', `rc-${(repetitions * 2 + 1).toString(16).padStart(6, '0')}`).replaceAll('rc-000042', `rc-${id}`);
  for (const [kind, source] of sample) blocks.push({ blockId: blocks.length, kind, source: next(source) });
  used += sampleBytes;
  repetitions += 1;
}
blocks.push({ blockId: blocks.length, kind: 'paragraph', source: 'x'.repeat(target - used) });
const markdown = blocks.map(block => block.source).join('\n\n');
assert.equal(Buffer.byteLength(markdown), target);
if (process.argv[2]) writeFileSync(process.argv[2], markdown);
const started = performance.now();
const result = indexDocument({ documentSession: 1, revision: 1, blocks });
const milliseconds = performance.now() - started;
assert.equal(result.items.length, repetitions * 8);
assert.equal(result.diagnostics.length, stressThreads ? repetitions * 2 : 0);
console.log(JSON.stringify({
  utf8Bytes: target, sha256: createHash('sha256').update(markdown).digest('hex'),
  items: result.items.length, blocks: blocks.length, diagnostics: result.diagnostics.length,
  milliseconds: Number(milliseconds.toFixed(2)),
  node: process.version, os: release(), architecture: arch(), cpu: cpus()[0]?.model,
}, null, 2));
