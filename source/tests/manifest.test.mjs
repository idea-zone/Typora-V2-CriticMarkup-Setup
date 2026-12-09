import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CAPABILITIES, registerApprovedCommands } from '../src/extension/main.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ext = join(root, 'src', 'extension');

const manifest = JSON.parse(readFileSync(join(ext, 'typora-extension.json'), 'utf8'));

test('manifest declares only the document:write permission', () => {
  assert.equal(manifest.permissions.document, 'write');
  assert.equal(Object.keys(manifest.permissions).length, 1);
});

test('manifest settings cover the contract keys', () => {
  const props = manifest.contributes.configuration.properties;
  for (const key of ['commentAuthor', 'commentType', 'commentTime', 'resolutionMode', 'autoOpenPanel', 'enhancedRenderingEnabled', 'experimentalWriteEnabled']) {
    assert.ok(Object.hasOwn(props, key), 'missing setting ' + key);
    assert.ok('default' in props[key], 'setting without default ' + key);
  }
  assert.equal(Object.hasOwn(props, 'acceptedViewEnabled'), false);
  assert.deepEqual(props.resolutionMode.enum, ['modify', 'mark']);
  assert.equal(props.resolutionMode.default, 'modify');
  assert.deepEqual(props.resolutionMode.enumLabels, ['修改', '标记']);
  assert.match(props.resolutionMode.description, /增强审阅和审批/u);
  assert.equal(props.footnoteCommentsEnabled.type, 'boolean');
  assert.equal(props.footnoteCommentsEnabled.default, true);
  assert.equal(props.commentDateTimeFormat.default, 'yyyyMMdd HH:mm');
  assert.equal(props.commentTodayTimeFormat.default, 'HH:mm');
  for (const setting of [props.commentDateTimeFormat, props.commentTodayTimeFormat]) {
    assert.equal(setting.type, 'string');
    assert.match(setting.description, /审阅和审批/u);
  }
});

test('manifest entries exist on disk', () => {
  const entries = [manifest.main, manifest.background, ...manifest.contributes.detailViews.map(v => v.entry)];
  for (const entry of entries) {
    assert.ok(existsSync(join(ext, entry)), 'missing entry ' + entry);
  }
});

test('approval is named in the host tab and the panel starts with its toolbar', () => {
  const review = manifest.contributes.detailViews.find(view => view.id === 'review');
  assert.equal(review.title, '审批');
  assert.equal(review.icon, 'message-square-diff');
  assert.ok(existsSync(join(ext, 'views', 'icons', `${review.icon}.svg`)));
  const html = readFileSync(join(ext, review.entry), 'utf8');
  assert.match(html, /<body>\s*<header class="toolbar-dock">/u);
  assert.match(html, /id="review-summary"[\s\S]*class="tools"[\s\S]*id="review-search"[\s\S]*id="performance-diagnostics"[\s\S]*id="items"/u);
  assert.doesNotMatch(html, /<h1\b/u);
  assert.match(html, /id="selection-draft"/u);
  assert.match(html, /id="performance-diagnostics"[\s\S]*性能诊断/u);
  const approvalSources = ['views/panel.js', 'views/session.js', manifest.main]
    .map(file => readFileSync(join(ext, file), 'utf8'));
  for (const source of approvalSources) {
    assert.doesNotMatch(source, /\b(?:prepareWrite|reviewFrom|reviewTo|activateSharedView)\b|experiments\/native-review/u);
  }
  const css = readFileSync(join(ext, 'views/panel.css'), 'utf8');
  for (const name of ['plus', 'minus', 'replace', 'highlighter', 'message-square', 'check', 'x', 'check-check', 'layers', 'ellipsis']) {
    assert.ok(css.includes(`url('icons/${name}.svg')`), 'missing icon style ' + name);
    assert.ok(existsSync(join(ext, 'views', 'icons', name + '.svg')), 'missing icon asset ' + name);
  }
  assert.ok(existsSync(join(ext, 'views', 'icons', 'LICENSE.txt')));
});

test('package ships MIT license and third-party notices', () => {
  assert.ok(existsSync(join(ext, 'LICENSE')));
  assert.ok(existsSync(join(ext, 'THIRD_PARTY_NOTICES.md')));
  const license = readFileSync(join(ext, 'LICENSE'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /AlexShyXie/);
});

test('manifest matches Worker registration for the bundled capabilities', () => {
  const declared = manifest.contributes.commands.map(({ id }) => id);
  const registered = [];
  registerApprovedCommands(CAPABILITIES, id => registered.push(id));
  assert.deepEqual(declared, registered);
  assert.deepEqual(declared, ['refresh-review-panel']);
});

test('manifest description is intact UTF-8 (no replacement chars)', () => {
  assert.ok(manifest.description && !/\uFFFD/.test(manifest.description));
});
