// Validate the V2 test specification package.
//
// Checks (specification-based, NOT execution results):
//  - every cases/TEST-* directory has test.md, data/README.md, evidence/README.md
//  - every test.md has the 16 required sections in order
//  - Basic information has Test ID / Execution mode / Initial status
//  - every Initial status is NOT_RUN or BLOCKED (no fabricated PASS/FAIL)
//  - no "PASS"/"FAIL" execution claims inside test bodies
//  - traceability.md covers FR-01..FR-14 and NFR-01..NFR-08
//  - index.md statistics match actual case/mode counts
//
// Usage: node scripts/validate-testing.mjs [testing-root]
// Exit code 0 = pass, 1 = problems found.

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2]
  || join(dirname(dirname(fileURLToPath(import.meta.url))), 'docs/artifacts/V2/v2.0.0+20261130/testing');

const SECTIONS = [
  'Basic information', 'Background and test purpose', 'Traceability', 'Preconditions',
  'Test data', 'Operation steps', 'Expected results / hard assertions', 'AI evaluation rubric',
  'Forbidden behaviors', 'Acceptance criteria', 'Actual results', 'Test status',
  'Test evidence', 'Issues and defect cleanup', 'Recovery / cleanup', 'Coverage check',
];

const problems = [];
const note = msg => problems.push(msg);

if (!existsSync(root)) { console.error('testing root not found: ' + root); process.exit(1); }

// --- cases ---
const casesDir = join(root, 'cases');
const dirs = existsSync(casesDir) ? readdirSync(casesDir).filter(d => statSync(join(casesDir, d)).isDirectory()) : [];
const modes = { AUTO: 0, MANUAL: 0, HYBRID: 0 };
const states = { NOT_RUN: 0, BLOCKED: 0 };
const seenIds = new Set();

for (const dir of dirs) {
  const base = join(casesDir, dir);
  for (const rel of ['test.md', 'data/README.md', 'evidence/README.md']) {
    if (!existsSync(join(base, rel))) note(`${dir}: missing ${rel}`);
  }
  const file = join(base, 'test.md');
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  for (const [i, sec] of SECTIONS.entries()) {
    const re = new RegExp('^##\\s+' + (i + 1) + '\\.\\s+' + sec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm');
    if (!re.test(text)) note(`${dir}: missing section ${i + 1}. ${sec}`);
  }
  const idm = text.match(/\|\s*Test ID\s*\|\s*(TEST-\d+[^|]*?)\s*\|/);
  const modeM = text.match(/\|\s*Execution mode\s*\|\s*(AUTO|MANUAL|HYBRID)\s*\|/);
  const stateM = text.match(/\|\s*Initial status\s*\|\s*(NOT_RUN|BLOCKED|PASS|FAIL)\s*\|/);
  if (!idm) note(`${dir}: missing Test ID`);
  if (!modeM) note(`${dir}: missing/invalid Execution mode`);
  if (!stateM) note(`${dir}: missing/invalid Initial status`);
  if (idm) { if (seenIds.has(idm[1])) note(`${dir}: duplicate Test ID ${idm[1]}`); seenIds.add(idm[1]); }
  if (modeM) modes[modeM[1]] += 1;
  if (stateM) {
    if (stateM[1] === 'PASS' || stateM[1] === 'FAIL') note(`${dir}: initial status must not be ${stateM[1]}`);
    else states[stateM[1]] += 1;
  }
  // No fabricated execution claims in body sections (allow inside forbidden-behavior wording).
  const body = text.split(/^##\s+9\./m)[0]; // before Forbidden behaviors
  if (/\bPASS\b|\bFAIL\b/.test(body) && !/禁止|forbidden|N\/A/i.test(body)) {
    note(`${dir}: body contains PASS/FAIL token`);
  }
}

// --- traceability coverage ---
const traceFile = join(root, 'traceability.md');
if (existsSync(traceFile)) {
  const trace = readFileSync(traceFile, 'utf8');
  for (let i = 1; i <= 14; i++) {
    const id = 'FR-' + String(i).padStart(2, '0');
    if (!trace.includes(id)) note(`traceability: missing ${id}`);
  }
  for (let i = 1; i <= 8; i++) {
    const id = 'NFR-' + String(i).padStart(2, '0');
    if (!trace.includes(id)) note(`traceability: missing ${id}`);
  }
} else note('missing traceability.md');

// --- index statistics ---
const indexFile = join(root, 'index.md');
if (existsSync(indexFile)) {
  const idx = readFileSync(indexFile, 'utf8');
  const total = (idx.match(/\|\s*用例合计\s*\|\s*(\d+)\s*\|/) || [])[1];
  if (Number(total) !== dirs.length) note(`index: 用例合计 ${total} != actual ${dirs.length}`);
  for (const [name, actual] of [['AUTO', modes.AUTO], ['MANUAL', modes.MANUAL], ['HYBRID', modes.HYBRID]]) {
    const m = idx.match(new RegExp('\\|\\s*' + name + '\\s*\\|\\s*(\\d+)\\s*\\|'));
    if (m && Number(m[1]) !== actual) note(`index: ${name} ${m[1]} != actual ${actual}`);
  }
  const nr = idx.match(/\|\s*初始 NOT_RUN\s*\|\s*(\d+)\s*\|/);
  const bl = idx.match(/\|\s*初始 BLOCKED\s*\|\s*(\d+)\s*\|/);
  if (nr && Number(nr[1]) !== states.NOT_RUN) note(`index: NOT_RUN ${nr[1]} != actual ${states.NOT_RUN}`);
  if (bl && Number(bl[1]) !== states.BLOCKED) note(`index: BLOCKED ${bl[1]} != actual ${states.BLOCKED}`);
} else note('missing index.md');

// --- report ---
const summary = { cases: dirs.length, modes, states, problems: problems.length };
console.log(JSON.stringify(summary, null, 2));
if (problems.length) {
  console.error('\nPROBLEMS:');
  for (const p of problems) console.error(' - ' + p);
  process.exit(1);
}
console.log('\nTESTING_SPEC_OK');
