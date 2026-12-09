import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyBulkResult,
  createSnapshotRecord,
  normalizeDocument,
  planBulkAccept,
  planIsNoop,
  planSingleEdit,
  sameMarkdown,
  snapshotCleanupAllowed,
  validateSnapshot,
  verifySingleEdit,
} from '../src/extension/views/transaction.js';
import { indexDocument } from '../src/extension/views/review-index.js';
import { tokensFromItems } from '../src/extension/views/tokens.js';

test('single edit plan rejects stale ranges and verifies exact replacement', () => {
  const source = '甲乙甲';
  const ok = planSingleEdit({ source, start: 1, end: 2, expected: '乙', replacement: '{~~乙~>丙~~}' });
  assert.equal(ok.ok, true);
  assert.equal(ok.after, '甲{~~乙~>丙~~}甲');
  assert.equal(verifySingleEdit(source, ok, '甲{~~乙~>丙~~}甲'), true);
  assert.equal(verifySingleEdit(source, ok, '甲{~~乙~>丙~~}乙'), false);
  const stale = planSingleEdit({ source, start: 1, end: 2, expected: '丙', replacement: 'X' });
  assert.deepEqual(stale, { ok: false, code: 'stale' });
  assert.equal(planSingleEdit({ source, start: 3, end: 2, expected: '', replacement: 'X' }).code, 'stale');
});

function parseTokens(source) {
  const index = indexDocument({ documentSession: 1, revision: 1,
    blocks: [{ blockId: 'p', kind: 'paragraph', source }] });
  return tokensFromItems(source, index.items);
}

test('bulk accept plan produces intended text and is a no-op when empty', () => {
  const source = '{++新++} {--旧--} {==锚==}{>>评论<<}';
  const plan = planBulkAccept(source, parseTokens(source));
  assert.equal(plan.original, source);
  assert.equal(plan.count, 2);
  assert.equal(plan.intended, '新  {==锚==}{>>评论<<}');
  assert.equal(planIsNoop(plan), false);
  assert.equal(planIsNoop(planBulkAccept('plain', [])), true);
});

test('bulk accept skips handled revisions and edits only pending ones', () => {
  const raw = '{--旧--}';
  const source = `~~{++新++}~~ 与 ${raw}`;
  const start = source.indexOf(raw);
  const plan = planBulkAccept(source, parseTokens(source), 'mark');
  assert.equal(plan.intended, '~~{++新++}~~ 与 ~~{--旧--}~~');
  assert.equal(plan.count, 1);
  assert.deepEqual(plan.edits, [{ from: start, to: start + raw.length, expected: raw, text: `~~${raw}~~` }]);
  assert.equal(planIsNoop(planBulkAccept(plan.intended, parseTokens(plan.intended), 'mark')), true);
});

test('sameMarkdown allows only CRLF/LF and trailing-newline normalization', () => {
  assert.equal(sameMarkdown('a\r\nb\r\n', 'a\nb\n'), true);
  assert.equal(sameMarkdown('a\nb', 'a\nb\n'), true);
  assert.equal(sameMarkdown('a b', 'a  b'), false);
  assert.equal(sameMarkdown('a\nb', 'a\nc'), false);
  assert.equal(normalizeDocument('x\r\ny'), 'x\ny\n');
});

test('snapshot record validates identity, content and status', () => {
  const record = createSnapshotRecord({ snapshotId: 's1', documentRef: 'docA', original: 'O', intended: 'I', createdAt: '2026-11-30T00:00:00Z' });
  assert.equal(record.status, 'prepared');
  assert.equal(validateSnapshot({ ...record }, record).ok, true);
  assert.equal(validateSnapshot({ ...record, original: 'X' }, record).reason, 'original');
  assert.equal(validateSnapshot({ ...record, documentRef: 'docB' }, record).reason, 'identity');
  assert.equal(validateSnapshot({ ...record, status: 'writing' }, record).reason, 'status');
  assert.equal(validateSnapshot(null, {}).reason, 'missing');
});

test('bulk result classification protects against cross-document writes', () => {
  const record = createSnapshotRecord({ snapshotId: 's1', documentRef: 'docA', original: 'O', intended: 'I' });
  assert.equal(classifyBulkResult(record, 'I', { documentRef: 'docA' }), 'committed');
  assert.equal(classifyBulkResult(record, 'O', { documentRef: 'docA' }), 'failed');
  assert.equal(classifyBulkResult(record, 'partial', { documentRef: 'docA' }), 'rolling-back');
  assert.equal(classifyBulkResult(record, 'I', { documentRef: 'docB' }), 'recovery-required');
  assert.equal(snapshotCleanupAllowed('committed'), true);
  assert.equal(snapshotCleanupAllowed('recovery-required'), false);
});
