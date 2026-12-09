import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeSource } from '../src/experiments/native-review/prepare.mjs';

const chrome = process.argv[2];
if (!chrome) throw new Error('Pass the absolute path to a Chromium browser.');

function mockSdk() {
  const capabilities = {};
  if (sessionStorage.getItem('testWrite')) capabilities['G-WRITE'] = 'available';
  if (sessionStorage.getItem('testBulk')) capabilities['G-BULK'] = 'available';
  if (sessionStorage.getItem('testClipboard')) capabilities['G-CLIP'] = 'available';
  const mailbox = new Map([['review-capabilities', { capabilities }]]);
  window.enableWrite = () => { capabilities['G-WRITE'] = 'available'; capabilities['G-BULK'] = 'available'; };
  window.disableWrite = () => { delete capabilities['G-WRITE']; delete capabilities['G-BULK']; };
  window.reveals = [];
  window.actions = [];
  window.typora = { view: {
    onDocument(callback) {
      window.documentSubscriptions = (window.documentSubscriptions ?? 0) + 1;
      window.deliver = payload => { window.latestBlocks = payload.blocks; return callback(payload); };
      return () => {
        window.deliver = undefined;
        sessionStorage.setItem('documentUnsubscriptions', String(Number(sessionStorage.getItem('documentUnsubscriptions')) + 1));
      };
    },
    settings: async () => window.commentDisplaySettings ?? {},
    reveal(range) {
      if (Object.keys(range).some(key => !['blockId', 'from', 'to'].includes(key))) throw new Error('Private reveal option');
      window.reveals.push(range);
      return window.revealResult;
    },
    async insertMarkdown(markup) { window.inserted = markup; return true; },
    postMessage: async () => {},
    storage: {
      async set(key, request) {
        if (request.action === 'source-lines') {
          mailbox.set(key, { ...request, phase: 'result', code: 'source-lines', lines: request.blockIds.map(id => [id, 12]) });
          return;
        }
        const result = code => mailbox.set(key, { expires: request.expires, phase: 'result', code });
        const previous = mailbox.get(key);
        if (request.phase === 'running') {
          if (request.input === null) return result('cancel');
          if (request.input !== undefined) {
            window.submitted = request.input;
            if (window.toolbarResult) return result(window.toolbarResult);
            const { action, selected } = previous;
            const opening = action === 'substitution' ? `{~~${selected}~>${request.input}~~}`
              : `{==${selected}==}{>>${request.input.type}: ${request.input.body}<<}`;
            mailbox.set(key, { ...previous, phase: 'select', opening });
            return;
          }
          if (request.selected === true) {
            if (previous.action === 'bulk-accept') return result('done');
            mailbox.set(key, { ...previous, phase: 'replace' });
            return;
          }
          return result(request.applied === true ? 'done' : 'failed');
        }
        window.actions.push(request.action);
        if (request.action === 'resolve' || request.action === 'bulk-accept') window.reviewRequest = request;
        if (request.action === 'thread-replace') {
          window.commentWrite = request;
          if (window.pauseCommentWrite) {
            window.pauseCommentWrite = false;
            await new Promise(resolve => { window.finishCommentWrite = resolve; });
          }
          return result(window.commentWriteResult ?? 'done');
        }
        const tools = ['addition', 'deletion', 'substitution', 'highlight', 'comment'];
        const bulkSelect = request.action === 'bulk-accept' && window.exerciseBulkSelect;
        if (tools.includes(request.action) || bulkSelect) {
          if (bulkSelect ? request.focusEditor !== true : request.viaView !== true) throw new Error('Public Detail View write protocol was bypassed');
          const block = window.latestBlocks?.[0];
          if (!block?.text) return result('select');
          const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(block.text));
          const hash = [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
          const range = { blockId: block.id, start: 0, end: 1 };
          const selected = block.text[0];
          const wrapper = { addition: '++', deletion: '--', highlight: '==' }[request.action];
          mailbox.set(key, { phase: wrapper || bulkSelect ? 'select' : 'input', expires: window.inputTtl ? Date.now() + window.inputTtl : request.expires,
            range, hash, selected, action: request.action, opening: wrapper ? `{${wrapper}${selected}${wrapper}}` : undefined });
          return;
        }
        return result(request.action === 'locate' ? request.verifyCaret ? 'caret-located' : 'block' : 'done');
      },
      async get(key) {
        if (key === 'review-capabilities' && window.pauseCapabilityRead) {
          window.pauseCapabilityRead = false;
          return new Promise(resolve => { window.finishCapabilityRead = resolve; });
        }
        const state = mailbox.get(key);
        if (state?.phase === 'input' && window.pauseInputRead) {
          window.pauseInputRead = false;
          await new Promise(resolve => { window.finishInputRead = resolve; });
        }
        return mailbox.get(key);
      },
      async remove(key) { mailbox.delete(key); },
    },
  } };
}
const sdk = '(' + mockSdk.toString() + ')();';

async function checkPanel() {
  const assert = (condition, label = 'Unexpected panel state') => { if (!condition) throw new Error(label); };
  const source = '甲 {++新++} {==锚==}{>>第一条<<}{author="Ada">><img src=x>第二条<<} {==单独==}';
  const send = (text, switched) => window.deliver({ switched, blocks: [{ id: 'p', type: 'paragraph', text }] });
  const items = () => [...document.querySelectorAll('.item-label')].map(label => label.textContent);
  const filter = name => document.querySelector('[data-filter="' + name + '"]').click();
  const icon = index => document.querySelectorAll('.comment-icon')[index];
  const contents = () => document.querySelector('#items').textContent;
  try {
    send(source, true);
    assert(items().join('|') === '新增|评论|高亮', 'initial item labels');
    const tools = [...document.querySelectorAll('[data-action]')];
    assert(tools.map(button => button.querySelector('[data-icon]').dataset.icon).join(',') ===
      'plus,minus,replace,highlighter,message-square', 'toolbar icon order');
    const dock = document.body.firstElementChild;
    assert(dock.matches('.toolbar-dock') && dock.querySelector('.review-query') && dock.querySelectorAll('.filters button').length === 5,
      'sticky toolbar contains search and all five filters');
    assert(!document.querySelector('h1'), 'no duplicate approval heading');
    assert(document.querySelector('[data-op="change-accept"] [data-icon="check"]'), 'accept icon');
    assert(document.querySelector('[data-op="change-reject"] [data-icon="x"]'), 'reject icon');
    assert(tools.every(button => button.disabled), 'G-WRITE closed');
    const bulkActions = document.getElementById('bulk-actions');
    const bulkMore = document.getElementById('bulk-more');
    const bulkAccept = document.getElementById('accept-all');
    assert(bulkMore.parentElement.matches('.review-header'), 'more is in the review header');
    assert(bulkMore.hidden, 'G-BULK hidden');
    window.enableWrite();
    window.deliver({ switched: true, blocks: [{ id: 'p', type: 'paragraph', text: source }] });
    for (const button of document.querySelectorAll('[data-action]')) button.disabled = false;
    assert([...document.querySelectorAll('[data-action]')].every(button => !button.disabled));
    const menuOpen = () => bulkActions.matches(':popover-open');
    assert(!bulkMore.hidden && !menuOpen(), 'bulk actions are available and closed');
    assert(!bulkAccept.checkVisibility(), 'bulk buttons are hidden until opened');
    assert(contents().includes('第一条') && contents().includes('第二条'));
    // A stale DOM dispatch must still be stopped by the shared action gate.
    bulkMore.click();
    assert(menuOpen(), 'more opens the bulk actions');
    window.disableWrite();
    send(source, false);
    assert(bulkMore.hidden && !menuOpen(), 'revocation hides and closes bulk actions');
    bulkAccept.disabled = false;
    bulkAccept.click();
    await new Promise(r => setTimeout(r, 20));
    assert(!document.getElementById('confirm-dialog').open, 'revoked bulk gate blocks stale dispatch');
    window.enableWrite();
    send(source, false);
    filter('revision');
    assert(items().join('|') === '新增');
    filter('highlight');
    assert(items().join('|') === '评论|高亮');
    const [attached, standalone] = document.querySelectorAll('#items .item');
    assert(attached.querySelector('.review-quote').textContent === '锚');
    assert(attached.querySelector('.comment-content').textContent.includes('第一条'));
    assert(standalone.querySelector('.review-quote').textContent === '单独');
    assert(!standalone.querySelector('.comment-content'));
    assert(standalone.querySelector('[data-op="highlight-delete"] [data-icon="trash"]') &&
      standalone.querySelector('[data-op="highlight-resolve"] [data-icon="check"]'), 'standalone highlight has separate resolve and delete icons');
    assert(attached.dataset.kind === 'comment' && attached.hasAttribute('data-highlight-comment') &&
      attached.querySelectorAll('.comment-content').length === 2 && !attached.querySelector('[data-op]'), 'read-only highlight comments remain grouped');
    filter('all');
    assert(items().join('|') === '新增|评论|高亮');
    bulkMore.click();
    assert(menuOpen() && bulkAccept.checkVisibility(), 'open bulk actions are visible');
    bulkAccept.click();
    assert(!menuOpen(), 'choosing a bulk action closes the dropdown');
    for (let n = 0; n < 50 && !document.getElementById('confirm-dialog').open; n++) await new Promise(r => setTimeout(r, 10));
    assert(document.getElementById('confirm-dialog').open, 'bulk confirmation opens');
    assert(document.activeElement.id === 'confirm-cancel', 'bulk confirmation defaults to cancel');
    document.getElementById('confirm-cancel').click();
    assert(!window.actions.includes('bulk-accept'), 'cancelled bulk confirmation performs no write');
    filter('comment');
    assert(items().join() === '评论');
    assert(icon(0).tagName === 'BUTTON' && icon(0).getAttribute('aria-label').includes('收回'));
    assert(icon(0).getAttribute('aria-expanded') === 'true');
    icon(0).click();
    assert(icon(0).getAttribute('aria-expanded') === 'false' && !contents().includes('第一条'));
    assert(contents().includes('<img src=x>第二条') && !document.querySelector('#items img'));
    filter('all');
    filter('comment');
    assert(icon(0).getAttribute('aria-expanded') === 'false' && icon(1).getAttribute('aria-expanded') === 'true');
    const locate = document.querySelector('li[aria-label="定位第 2 项"]');
    assert(locate.tabIndex === 0 && !document.querySelector('.locate-button, .reply-locate'));
    locate.querySelector('.item-heading').click();
    for (let n = 0; n < 50 && !locate.closest('li').querySelector('[role="status"]').textContent; n++) await new Promise(r => setTimeout(r, 10));
    assert(locate.closest('li').querySelector('[role="status"]').textContent.includes('已定位到原文'));
    const anchorStart = source.indexOf('{==锚==}');
    assert(JSON.stringify(window.reveals) === JSON.stringify([{ blockId: 'p', from: anchorStart, to: anchorStart }]));
    assert(locate.hasAttribute('data-located'), 'located card has local visual feedback');
    const locateRequests = window.actions.filter(action => action === 'locate').length;
    window.revealResult = false;
    locate.click();
    for (let n = 0; n < 50 && !locate.closest('li').querySelector('[role="status"]').textContent.includes('不可用'); n++) await new Promise(r => setTimeout(r, 10));
    assert(locate.closest('li').querySelector('[role="status"]').textContent.includes('不可用'), 'reveal failure status');
    window.revealResult = undefined;
    const beforeTools = window.reveals.length;
    const beforeActions = window.actions.length;
    assert(window.actions.filter(action => action === 'locate').length > locateRequests, 'failed reveal has location feedback');
    const submit = (input, isComposing = false) => input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', ctrlKey: true, isComposing, bubbles: true, cancelable: true,
    }));
    for (const button of document.querySelectorAll('[data-action]')) {
      assert(!button.disabled && button.title === button.getAttribute('aria-label'));
      button.click();
      assert(!dock.querySelector('form'), 'draft waits for the captured range');
      if (['substitution', 'comment'].includes(button.dataset.action)) {
        for (let n = 0; n < 50 && !dock.querySelector('form'); n++) await new Promise(r => setTimeout(r, 10));
        const form = dock.querySelector('form');
        assert(form?.dataset.draftKind === button.dataset.action && !document.querySelector('dialog[open]'));
        const replacing = button.dataset.action === 'substitution';
        const input = form.querySelector('.draft-input');
        assert(document.activeElement === input && button.getAttribute('aria-expanded') === 'true');
        if (replacing) {
          assert(form.querySelector('.draft-original').textContent === '甲');
          submit(input);
          assert(form.isConnected, 'empty input stays in the toolbar');
        } else {
          assert(form.querySelector('.comment-author').textContent === '审阅人');
          form.querySelector('select').value = 'ASK';
        }
        input.value = '测试输入';
        submit(input, true);
        assert(form.isConnected && !input.readOnly, 'IME composition does not submit');
        submit(input);
      }
      for (let n = 0; n < 80 && button.disabled; n++) await new Promise(r => setTimeout(r, 10));
      assert(document.getElementById('edit-feedback').textContent === '已写入正文。', `toolbar action ${button.dataset.action}`);
      assert(!dock.querySelector('form'));
    }
    assert(window.submitted.body === '测试输入' && window.submitted.type === 'ASK');
    assert(window.inserted === '{==甲==}{>>ASK: 测试输入<<}');
    assert(document.querySelector('#toggle-accepted, #accepted-view') === null);
    const copy = document.getElementById('copy-clean');
    const hasClipboard = !!sessionStorage.getItem('testClipboard');
    assert(copy.hidden === !hasClipboard);
    assert(copy.disabled === !hasClipboard);
    const toolReveals = window.reveals.slice(beforeTools);
    assert(toolReveals.length === 5 && toolReveals.every(range => range.blockId === 'p' && range.from === 0 && range.to === 1));
    assert(window.actions.slice(beforeActions).join() === 'addition,deletion,substitution,highlight,comment');
    send(source, false);
    assert(items().join() === '评论' && contents().includes('第一条') && contents().includes('第二条'));
    assert(document.querySelector('.location-feedback').textContent === '');
    icon(0).click();
    send(source, true);
    assert(items().length === 3 && icon(0).getAttribute('aria-expanded') === 'true');
    const injection = '<script>window.__xss = true</script><style>body{display:none}</style><span onclick="window.__xss = true">文本</span>\\n\\n长换行';
    window.deliver({ switched: true, blocks: [{ id: 'unsafe', type: 'paragraph', text: `{>>${injection}<<}` }] });
    const renderedText = document.querySelector('#items').textContent;
    assert(renderedText.includes('<script>') && renderedText.includes('onclick=') && renderedText.includes('长换行'), 'source text preserved');
    assert(!document.querySelector('#items script') && !document.querySelector('#items style') && !document.querySelector('#items [onclick]'), 'source cannot create executable nodes');
    assert(window.__xss === undefined, 'injection did not execute');
    const now = new Date();
    const stamp = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 11, 20, 3).toISOString();
    send(`{>>rc-timing|甲|2001-02-03T09:08:07|NOTE: 旧批注<<}{>>rc-timing|乙|${stamp}|REPLY: 今日回复<<}`, true);
    const times = () => [...document.querySelectorAll('.comment-time')].map(time => time.textContent).join('|');
    assert(times() === '20010203 09:08|11:20', 'default comment and reply time formats');
    window.commentDisplaySettings = { commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss', commentTodayTimeFormat: 'HH:mm:ss' };
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(times() === '03/02/2001 09:08:07|11:20:03', 'custom time formats refresh for existing cards');
    window.deliver({ switched: true, blocks: [
      { id: 'p', type: 'paragraph', text: '==原生高亮==[^note]{++后续修订++}' },
      { id: 'note', type: 'def_footnote', text: '[^note]: 脚注批注正文' },
    ] });
    const noteNumbers = () => [...document.querySelectorAll('.item-number')].map(node => node.textContent).join(',');
    assert(contents().includes('脚注批注正文') && noteNumbers() === '#1,#2', 'footnote comment enabled by default');
    window.commentDisplaySettings.footnoteCommentsEnabled = false;
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(!contents().includes('脚注批注正文') && noteNumbers() === '#1', 'footnote opt-out reindexes the open document');
    window.commentDisplaySettings.footnoteCommentsEnabled = true;
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(contents().includes('脚注批注正文') && noteNumbers() === '#1,#2', 'footnote opt-in restores the card and numbering');
    send('{==高亮==}{>>甲<<}{>>乙<<}{>>丙<<} {>>一<<}{>>二<<}{>>三<<} {>>分隔<<}', true);
    const cards = [...document.querySelectorAll('#items > .item')];
    assert(cards.length === 3, 'adjacent runs share cards and a separator starts a new card');
    const body = thread => thread.querySelector('.comment-text').textContent;
    const peers = [...cards[0].querySelectorAll(':scope > .comment-thread')];
    assert(peers.map(body).join(',') === '甲,乙,丙', 'all highlighted notes are peers');
    assert(!cards[0].querySelector('.reply-fold'), 'highlight notes have no inferred nesting');
    const root = cards[1].querySelector(':scope > .comment-thread');
    const replies = [...root.querySelectorAll('.thread-replies > li > .comment-thread')];
    assert(body(root) === '一' && replies.map(body).join(',') === '二,三', 'both later notes reply directly to the first');
    assert(root.querySelector('summary').textContent === '2 条对首条批注的回复', 'direct reply relationship is labeled');
    const marks = ['{++加++}', '{--删--}', '{~~旧~>新~~}', '{==高亮==}', '{>>评论<<}'];
    const explicitReply = '{>>rc-test|甲|2026-12-08|REPLY: 明确回复<<}';
    const plainReply = '{>>后续批注<<}';
    const clickSource = `${marks.join(' ')} ${plainReply.replace('后续批注', '首条')}${plainReply} {>>rc-test|乙|2026-12-08|NOTE: 根<<}${explicitReply}`;
    send(clickSource, true);
    const clickCards = [...document.querySelectorAll('#items > li')];
    const waitReveal = async (activate, mark) => {
      const start = window.reveals.length;
      activate();
      for (let attempt = 0; attempt < 50 && window.reveals.length === start; attempt++) await new Promise(r => setTimeout(r, 10));
      const offset = clickSource.indexOf(mark);
      const target = window.reveals.at(-1);
      assert(window.reveals.length === start + 1 && target.from === offset && target.to === offset, `location for ${mark}`);
    };
    for (const [index, mark] of marks.entries()) {
      await waitReveal(() => clickCards[index].querySelector('.item-heading').click(), mark);
    }
    const inferred = clickCards[5].querySelector('.thread-replies .comment-text');
    await waitReveal(() => inferred.click(), plainReply);
    const explicit = clickCards[6].querySelector('.thread-reply');
    await waitReveal(() => explicit.querySelector('.comment-text').click(), explicitReply);
    await waitReveal(() => explicit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), explicitReply);
    const count = window.reveals.length;
    clickCards[6].querySelector('.reply-fold summary').click();
    clickCards[4].querySelector('.comment-icon').click();
    const selectedText = clickCards[0].querySelector('.diff-text');
    getSelection().selectAllChildren(selectedText);
    selectedText.click();
    getSelection().removeAllRanges();
    await new Promise(r => setTimeout(r, 30));
    assert(window.reveals.length === count, 'folding controls and a text selection do not trigger location');
    const first = '{>>rc-root|甲||NOTE: 首条<<}{>>rc-root|乙||REPLY: 首条的显式回复<<}';
    const second = '{>>rc-branch|甲||NOTE[mid=m-b]: 次条<<}';
    const branch = '{>>rc-branch|乙||REPLY[mid=m-r;to=m-b]: 次条的回复<<}';
    const leaf = '{>>rc-branch|丙||REPLY[mid=m-l;to=m-r]: 回复的回复<<}';
    send(first + second + branch + leaf + '{>>末条<<}', true);
    const mixed = document.querySelector('#items > li');
    assert(document.querySelectorAll('#items > li').length === 1, 'adding reply IDs keeps one approval card');
    const fold = mixed.querySelector(':scope > .comment-thread > .comment-content > .reply-fold');
    assert(mixed.querySelectorAll(':scope > .comment-thread').length === 1 &&
      fold.querySelector('summary').textContent === '3 条回复', 'explicit and inferred replies share one parent fold');
    const group = [...fold.querySelectorAll(':scope > ol > li')];
    assert(group.map(body).join(',') === '首条的显式回复,次条,末条');
    const originalBranch = group[1].querySelectorAll('.thread-reply');
    assert(originalBranch.length === 2 && body(originalBranch[1]) === '回复的回复' &&
      originalBranch[1].dataset.replyDepth === '1', 'nested reply stays below its own parent thread');
    window.deliver({ blocks: [] });
    assert(document.getElementById('status').textContent.includes('没有审阅项'));
    window.deliver({ blocks: null });
    assert(document.getElementById('review-summary').textContent.includes('没有打开的文档'));
    document.body.dataset.browserTest = 'pass';
  } catch (error) {
    document.body.dataset.browserTest = 'fail';
    document.body.dataset.browserError = error.stack;
  }
}

function editorBadgeStyles(css) {
  const style = document.createElement('style');
  style.textContent = css;
  const editor = document.createElement('div');
  editor.id = 'write';
  editor.className = 'wb-editor-page';
  const mark = (id, kind, extra = '') =>
    `<span id="${id}" class="md-critic md-critic-${kind} ${extra}"><span class="md-plain">${id}</span></span>`;
  const comment = (id, extra) => mark(id, 'comment', extra);
  editor.innerHTML = `
    <p>${mark('highlight', 'highlight')}${comment('anchored1')}${comment('anchored2')}${comment('anchored3')}${mark('next', 'addition')}</p>
    <p>${comment('first')}${comment('second')}${comment('third')}<span class="md-plain">间隔</span>${comment('afterText')}${comment('afterText2')}${mark('deletion', 'deletion')}${comment('afterDeletion')}</p>
    <p>${comment('newParagraph')}<del class="md-del">${comment('handled')}</del>${comment('afterHandled')}</p>
    <p>${comment('editing', 'md-expand')}${comment('afterEditing')}${comment('editingContinuation', 'md-expand')}</p>
    <p><mark id="footnoteAnchor" class="md-highlight">原生高亮</mark><sup id="footnoteRef" class="md-footnote" data-footnote-target="definition" role="doc-noteref" tabindex="0"><span class="md-plain">1</span></sup>
      <mark id="plainHighlight" class="md-highlight">独立高亮</mark><span class="md-plain">间隔</span><sup id="plainFootnote" class="md-footnote" data-footnote-target="definition"><span class="md-plain">1</span></sup>
      <mark id="unresolvedHighlight" class="md-highlight">缺失脚注</mark><span id="unresolvedRef" class="md-footnote md-no-ref">[^missing]</span></p>`;
  document.head.append(style);
  document.body.append(editor);
  try {
    const badges = Object.fromEntries([...editor.querySelectorAll('.md-critic')].map(node => [node.id, [
      getComputedStyle(node).counterIncrement,
      getComputedStyle(node, '::before').content,
    ]]));
    const footnoteBadges = () => {
      const anchor = editor.querySelector('#footnoteAnchor');
      const ref = editor.querySelector('#footnoteRef');
      return [getComputedStyle(anchor).counterIncrement, getComputedStyle(anchor, '::before').content,
        getComputedStyle(ref, '::after').content, getComputedStyle(ref.firstElementChild).clipPath, ref.tabIndex];
    };
    const footnoteEnabled = footnoteBadges();
    const ordinaryFootnotes = ['plainHighlight', 'plainFootnote', 'unresolvedHighlight', 'unresolvedRef'].map(id => {
      const node = editor.querySelector(`#${id}`);
      return [getComputedStyle(node).counterIncrement, getComputedStyle(node, '::after').content];
    });
    editor.classList.add('ty-source-mode');
    const footnoteSource = footnoteBadges();
    const sourceIncrements = [...editor.querySelectorAll('.md-critic')].map(node => getComputedStyle(node).counterIncrement);
    editor.classList.remove('ty-source-mode');
    style.textContent = css.replace('@media all { /* CriticMarkup footnote comments */', '@media not all { /* CriticMarkup footnote comments */');
    const footnoteDisabled = footnoteBadges();
    const criticAfterOptOut = getComputedStyle(editor.querySelector('#anchored2'), '::before').content;
    return { badges, sourceIncrements, footnoteEnabled, ordinaryFootnotes, footnoteSource, footnoteDisabled, criticAfterOptOut };
  } finally {
    editor.remove();
    style.remove();
  }
}

const extension = new URL('../src/extension/', import.meta.url);
const server = createServer(async (request, response) => {
  try {
    const path = request.url;
    if (path === '/__typora/view.js' || path === '/driver.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      response.end(path === '/driver.js' ? '(' + checkPanel.toString() + ')();' : sdk);
      return;
    }
    if (!/^\/views\/(?:icons\/)?[\w.-]+$/u.test(path)) {
      response.writeHead(404).end();
      return;
    }
    const resource = await readFile(new URL(path.slice(1), extension), 'utf8');
    const types = { html: 'text/html', css: 'text/css', svg: 'image/svg+xml' };
    const type = types[path.split('.').at(-1)] ?? 'text/javascript';
    response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    response.end(type === 'text/html' ? resource.replace('</body>', '<script type="module" src="/driver.js"></script></body>') : resource);
  } catch {
    response.writeHead(500).end();
  }
});

const profile = await mkdtemp(join(tmpdir(), 'criticmarkup-browser-'));

async function connectToPage(url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      const targets = await (await fetch('http://127.0.0.1:' + Number(port) + '/json/list')).json();
      const page = targets.find(target => target.type === 'page' && target.url === url);
      if (!page) throw new Error('Test page still opening');
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
      });
      return socket;
    } catch {
      await delay(100);
    }
  }
  throw new Error('Timed out connecting to the Chromium test page');
}

async function verifyPanel(url) {
  const socket = await connectToPage(url);
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    const callbacks = pending.get(reply.id);
    if (!callbacks) return;
    pending.delete(reply.id);
    if (reply.error) callbacks.reject(new Error(reply.error.message));
    else callbacks.resolve(reply.result);
  });
  socket.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(new Error('Chromium test page closed'));
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    assert.equal(exceptionDetails, undefined, result.description);
    return result.value;
  };
  const isExpanded = () => evaluate("document.activeElement.getAttribute('aria-expanded')");
  try {
    let status;
    for (let attempt = 0; attempt < 60 && !status; attempt += 1) {
      status = await evaluate('document.body?.dataset.browserTest');
      if (!status) await delay(50);
    }
    assert.equal(status, 'pass', await evaluate('document.body?.dataset.browserError'));
    await evaluate("window.deliver({blocks:[{id:'keyboard',type:'paragraph',text:'{>>键盘验证<<}'}]}); document.querySelector('.comment-icon').focus()");
    assert.equal(await isExpanded(), 'true');
    for (const [key, code, windowsVirtualKeyCode, expected] of [
      [' ', 'Space', 32, 'false'],
      ['Enter', 'Enter', 13, 'true'],
    ]) {
      const text = code === 'Enter' ? '\r' : ' ';
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, text, unmodifiedText: text });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
      assert.equal(await isExpanded(), expected);
    }

    const filters = "[...document.querySelectorAll('.filters button')]";
    const filterLayout = `(() => {
      const bounds = document.querySelector('.filters').getBoundingClientRect();
      const boxes = ${filters}.map(button => button.getBoundingClientRect());
      return {
        rows: new Set(boxes.map(box => box.top)).size,
        fits: boxes.every(box => box.left >= bounds.left && box.right <= bounds.right),
      };
    })()`;
    await send('Emulation.setDeviceMetricsOverride', { width: 445, height: 662, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(await evaluate(filterLayout), { rows: 1, fits: true });
    assert.deepEqual(await evaluate(`${filters}.map(button => {
      const icon = button.querySelector('.panel-icon');
      return [button.textContent, icon.dataset.icon, icon.getAttribute('aria-hidden')];
    })`), [
      ['全部', 'layers', 'true'], ['修订', 'replace', 'true'], ['评论', 'message-square', 'true'],
      ['高亮', 'highlighter', 'true'], ['已处理', 'check-check', 'true'],
    ]);
    await evaluate("document.querySelector('[data-filter=revision]').focus()");
    const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...space, text: ' ', unmodifiedText: ' ' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
    assert.deepEqual(await evaluate(`${filters}.filter(button => button.getAttribute('aria-pressed') === 'true')
      .map(button => button.dataset.filter)`), ['revision']);
    assert.equal(await evaluate("document.getElementById('status').textContent"), '当前筛选没有审阅项。');

    const source = '甲 {++新++} {==锚==}{>>第一条<<}{author="Ada">><img src=x>第二条<<} {==单独==}';
    await evaluate(`window.deliver({ switched: true, blocks: [{ id: 'p', type: 'paragraph', text: ${JSON.stringify(source)} }] }); window.submitted = null`);
    const trigger = `document.querySelector('[data-action="substitution"]')`;
    const selectionDraft = "document.querySelector('#selection-draft > form')";
    const draftInput = "document.querySelector('.inline-draft .draft-input')";
    const draftType = "document.querySelector('.inline-draft .draft-type')";
    const draftSubmit = "document.querySelector('.inline-draft .draft-submit')";
    const draftCancel = "document.querySelector('.inline-draft .draft-cancel')";
    const draftStatus = "document.querySelector('.inline-draft .draft-status')";
    const setBody = value => evaluate(`${draftInput}.value = ${JSON.stringify(value)}; ${draftInput}.dispatchEvent(new Event('input'))`);
    const waitFor = async expression => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (await evaluate(expression)) return;
        await delay(25);
      }
      assert.fail(`Timed out: ${expression}`);
    };
    const escape = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
    };
    for (const cancel of [escape, () => evaluate(`${draftCancel}.click()` )]) {
      await evaluate(`${trigger}.focus(); ${trigger}.click()`);
      await waitFor(`Boolean(${selectionDraft})`);
      assert.equal(await evaluate(`${draftInput}.value`), '');
      await setBody('取消后清除');
      await cancel();
      await waitFor(`!${selectionDraft} && !${trigger}.disabled`);
      assert.equal(await evaluate('window.submitted'), null);
      assert.equal(await evaluate(`document.activeElement === ${trigger}`), true);
    }

    const deliverSelection = (text, switched = false) => evaluate(`window.deliver({ switched: ${switched}, blocks: [
      { id: 'p', type: 'paragraph', text: ${JSON.stringify(text)} },
      { id: 'other', type: 'paragraph', text: '另一段更新' },
    ] })`);
    await evaluate(`${trigger}.click()`);
    await waitFor(`Boolean(${selectionDraft})`);
    await setBody('保留选区草稿');
    await deliverSelection(source + '原块变化');
    assert.equal(await evaluate(`${draftInput}.value`), '保留选区草稿');
    assert.equal(await evaluate(`${draftSubmit}.disabled`), true);
    assert.match(await evaluate(`${draftStatus}.textContent`), /原选区所在块已变化/u);
    await waitFor(`!${trigger}.disabled`);
    assert.equal(await evaluate('window.submitted'), null);
    await deliverSelection(source, true);
    assert.equal(await evaluate(`Boolean(${selectionDraft})`), false);

    await evaluate(`${trigger}.click()`);
    await waitFor(`Boolean(${selectionDraft})`);
    await setBody('同块不变');
    await deliverSelection(source);
    assert.equal(await evaluate(`${draftSubmit}.disabled`), false);
    assert.equal(await evaluate(`${draftInput}.value`), '同块不变');
    await evaluate(`${draftSubmit}.click()`);
    await waitFor(`!${trigger}.disabled`);
    assert.equal(await evaluate('window.submitted'), '同块不变');
    assert.equal(await evaluate('window.inserted'), '{~~甲~>同块不变~~}');

    await evaluate(`window.submitted = null; ${trigger}.click()`);
    await waitFor(`Boolean(${selectionDraft})`);
    await setBody('过时草稿');
    await evaluate(`window.pauseInputRead = true; ${draftSubmit}.click()`);
    await waitFor("typeof window.finishInputRead === 'function'");
    await deliverSelection(source + '提交后原块变化');
    await evaluate('window.finishInputRead()');
    await waitFor(`!${trigger}.disabled`);
    assert.equal(await evaluate('window.submitted'), null);
    assert.equal(await evaluate('window.inserted'), '{~~甲~>同块不变~~}');
    assert.equal(await evaluate(`${draftInput}.value`), '过时草稿');
    await deliverSelection(source, true);

    await evaluate(`window.inputTtl = 380; ${trigger}.click()`);
    await waitFor(`Boolean(${selectionDraft})`);
    await setBody('超时草稿');
    await waitFor(`!${trigger}.disabled && ${draftStatus}.textContent.includes('过期')`);
    assert.equal(await evaluate(`${draftInput}.value`), '超时草稿');
    await evaluate(`window.inputTtl = undefined; window.toolbarResult = 'syntax'; ${trigger}.click()`);
    await waitFor(`${draftSubmit} && !${draftSubmit}.disabled`);
    assert.equal(await evaluate(`${draftInput}.value`), '超时草稿');
    await evaluate(`${draftSubmit}.click()`);
    await waitFor(`!${trigger}.disabled && ${draftStatus}.textContent.includes('分隔符')`);
    assert.equal(await evaluate(`${draftInput}.value`), '超时草稿');
    await evaluate('window.toolbarResult = undefined');
    await deliverSelection(source, true);

    await send('Emulation.setDeviceMetricsOverride', { width: 260, height: 480, deviceScaleFactor: 1, mobile: false });
    assert.equal((await evaluate(filterLayout)).fits, true);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'approval fits a 260-pixel sidebar');
    await send('Emulation.setDeviceMetricsOverride', { width: 300, height: 480, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(await evaluate(filterLayout), { rows: 2, fits: true });
    await evaluate(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      function luminance(color) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, value => {
          const srgb = value / 255;
          return srgb <= .04045 ? srgb / 12.92 : ((srgb + .055) / 1.055) ** 2.4;
        });
        return .2126 * r + .7152 * g + .0722 * b;
      }
      window.contrast = (foreground, background) => {
        const a = luminance(foreground);
        const b = luminance(background);
        return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      };
    })()`);
    const moreButton = "document.getElementById('bulk-more')";
    const bulkPopover = "document.getElementById('bulk-actions')";
    const bulkOpen = `${bulkPopover}.matches(':popover-open')`;
    const filtersTop = await evaluate("document.querySelector('.filters').getBoundingClientRect().top");
    await evaluate(`${moreButton}.click()`);
    assert.equal(await evaluate(bulkOpen), true);
    assert.equal(await evaluate(`(() => {
      const more = ${moreButton}.getBoundingClientRect();
      const dropdown = ${bulkPopover}.getBoundingClientRect();
      return dropdown.top > more.bottom && Math.abs(dropdown.right - more.right) <= 1 &&
        dropdown.left >= 0 && dropdown.right <= innerWidth;
    })()`), true, 'dropdown anchors below More and stays inside the narrow sidebar');
    assert.equal(await evaluate("document.querySelector('.filters').getBoundingClientRect().top"), filtersTop);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x: 2, y: 85, button: 'left', clickCount: 1 });
    }
    assert.equal(await evaluate(bulkOpen), false);
    await evaluate(`${moreButton}.focus(); ${moreButton}.click()`);
    for (const type of ['rawKeyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    assert.equal(await evaluate(bulkOpen), false);
    for (const theme of ['light', 'dark']) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      assert.equal(await evaluate(`matchMedia('(prefers-color-scheme: ${theme})').matches`), true);
      assert.equal(await evaluate(`${filters}.every(button => {
        const style = getComputedStyle(button);
        const icon = getComputedStyle(button.querySelector('.panel-icon'));
        return window.contrast(style.color, style.backgroundColor) >= 4.5 &&
          window.contrast(icon.color, style.backgroundColor) >= 3;
      })`), true, `${theme} filter label and icon contrast`);
      assert.equal(await evaluate("document.querySelector('.review-flag').textContent"), '只读 · 该评论格式仅供查看');
      assert.equal(await evaluate(bulkOpen), false);
      await evaluate(`${moreButton}.focus()`);
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
      assert.equal(await evaluate(bulkOpen), true);
      for (const [shift, target] of [[false, 'accept-all'], [false, 'reject-all'], [true, 'accept-all']]) {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
        }
        assert.equal(await evaluate('document.activeElement.id'), target);
      }
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await waitFor("document.getElementById('confirm-dialog').open");
      assert.equal(await evaluate('document.activeElement.id'), 'confirm-cancel');
      const samples = await evaluate(`(() => {
        const modal = document.getElementById('confirm-dialog');
        const focused = getComputedStyle(document.activeElement);
        const style = getComputedStyle(modal);
        const disabled = getComputedStyle(document.getElementById('copy-clean'));
        const box = modal.getBoundingClientRect();
        return {
          dialog: contrast(style.color, style.backgroundColor),
          focus: contrast(focused.outlineColor, style.backgroundColor),
          disabled: contrast(disabled.color, disabled.backgroundColor),
          outline: focused.outlineStyle,
          fits: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        };
      })()`);
      assert.equal(samples.outline, 'solid', theme);
      assert.equal(samples.fits, true, theme);
      assert.ok(samples.dialog >= 4.5 && samples.focus >= 3 && samples.disabled >= 4.5, JSON.stringify({ theme, ...samples }));
      console.log(`${theme} contrast: dialog ${samples.dialog.toFixed(2)}, focus ${samples.focus.toFixed(2)}, disabled ${samples.disabled.toFixed(2)}`);
      await evaluate("document.getElementById('confirm-cancel').click()");
      await waitFor("!document.getElementById('accept-all').disabled");
      assert.equal(await evaluate("window.actions.includes('bulk-accept')"), false);
    }
    await evaluate(`${moreButton}.click()`);
    await evaluate(`window.deliver({ switched: true, blocks: [
      { id: 'p', type: 'paragraph', text: '{>>无作者时间的评语<<}' },
    ] })`);
    await waitFor("document.querySelector('.item-line')?.textContent === '第 12 行'");
    assert.equal(await evaluate("document.querySelector('.comment-type').value"), '');
    assert.equal(await evaluate("document.getElementById('items').querySelectorAll('.comment-avatar,.comment-time,.review-quote,.thread-replies').length"), 0);
    assert.equal(await evaluate("document.scrollingElement.scrollWidth <= innerWidth"), true);
    await evaluate(`(() => {
      window.commentWriteResult = 'failed';
      const select = document.querySelector('.comment-type');
      select.value = 'ASK';
      select.dispatchEvent(new Event('change'));
    })()`);
    await waitFor("window.commentWrite?.commentType === 'ASK' && !document.querySelector('.comment-type').disabled");
    assert.equal(await evaluate("document.querySelector('.comment-type').value"), '');
    assert.equal(await evaluate("window.commentWrite.commentBody === '无作者时间的评语' && !('text' in window.commentWrite)"), true);
    const editComment = "document.querySelector('.card-edit')";
    const rootReply = "document.querySelector('.comment-root .reply-trigger')";
    const cardDraft = "document.querySelector('#items .inline-draft')";
    assert.equal(await evaluate(`Boolean(${editComment}?.querySelector('[data-icon=pencil]') && !${editComment}.textContent && ${editComment}.getAttribute('aria-label'))`), true);
    await evaluate(`${rootReply}.click()`);
    await evaluate(`window.commentWriteResult = 'done'; ${draftType}.value = 'EDIT'`);
    await setBody('回复第一行\n第二行');
    await evaluate(`${draftSubmit}.click()`);
    await waitFor(`window.commentWrite?.replyBody?.includes('第二行') && !${cardDraft}`);
    assert.equal(await evaluate("window.commentWrite.replyCategory === 'EDIT' && window.commentWrite.replyTarget === 0"), true);
    assert.equal(await evaluate(`document.activeElement === ${rootReply}`), true);
    const deleteComment = "document.querySelector('[data-op=comment-delete]')";
    assert.equal(await evaluate(`${deleteComment}.querySelector('.panel-icon').dataset.icon`), 'trash');
    assert.match(await evaluate(`getComputedStyle(${deleteComment}.querySelector('.panel-icon')).maskImage`), /\/icons\/trash\.svg/u);
    await evaluate(`${deleteComment}.click()`);
    await waitFor("window.reviewRequest?.action === 'resolve' && window.reviewRequest.decision === 'delete'");
    const nested = '{>>rc-browser|Ada||NOTE[mid=m-root]: 原评论<<}{>>rc-browser|Bo||REPLY[mid=m-first;to=m-root]: 第一条<<}{>>rc-browser|陈编辑员||REPLY[mid=m-child;to=m-first;kind=NOTE]: 子回复<<}';
    const leaf = '{>>rc-browser|陈编辑员||REPLY[mid=m-child;to=m-first;kind=NOTE]: 子回复<<}';
    const deliverNested = (text, switched = false) => evaluate(`window.deliver({switched:${switched},blocks:[{id:'nested',type:'paragraph',text:${JSON.stringify(text)}}]})`);
    await deliverNested(nested, true);
    const nestedEdit = "[...document.querySelectorAll('.reply-edit')].at(-1)";
    const nestedReply = "[...document.querySelectorAll('.thread-reply .reply-trigger')].at(-1)";
    const locateCount = await evaluate('window.reveals.length');
    for (const theme of ['light', 'dark']) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      await waitFor(`${nestedEdit} && !(${nestedEdit}).disabled && !${trigger}.disabled`);
      await evaluate(`(${nestedEdit}).focus(); (${nestedEdit}).click()`);
      assert.deepEqual(await evaluate(`(() => {
        const form = ${cardDraft};
        const bounds = form.getBoundingClientRect();
        const header = form.querySelector('.draft-header').getBoundingClientRect();
        const input = ${draftInput}.getBoundingClientRect();
        return { avatar: form.querySelector('.comment-avatar').textContent, name: form.querySelector('.comment-author').textContent,
          type: ${draftType}.value, body: ${draftInput}.value, focused: document.activeElement === ${draftInput},
          fits: bounds.left >= 0 && bounds.right <= innerWidth && header.bottom <= input.top &&
            ${draftCancel}.getBoundingClientRect().right <= bounds.right && ${draftSubmit}.getBoundingClientRect().right <= bounds.right };
      })()`), { avatar: '陈', name: '陈编辑员', type: 'NOTE', body: '子回复', focused: true, fits: true });
      if (theme === 'light') await escape();
      else await evaluate(`${draftCancel}.click()`);
      assert.equal(await evaluate(`document.activeElement === (${nestedEdit})`), true);
    }
    assert.equal(await evaluate('window.reveals.length'), locateCount, 'message forms do not locate');

    const prefix = '{++前插++} ';
    await evaluate(`(${nestedEdit}).click(); ${draftType}.value = 'PRAISE'; window.commentWriteResult = 'syntax'`);
    await setBody('编辑草稿');
    await deliverNested(prefix + nested);
    assert.equal(await evaluate(`${draftInput}.value === '编辑草稿' && ${draftType}.value === 'PRAISE' && !${draftSubmit}.disabled`), true);
    await evaluate(`${draftSubmit}.click()`);
    await waitFor(`window.commentWrite?.commentBody === '编辑草稿' && !${draftSubmit}.disabled`);
    assert.deepEqual(await evaluate(`(() => {
      const w = window.commentWrite;
      return [w.start, w.end, w.expected, w.commentType, w.hash.length, 'text' in w];
    })()`), [prefix.length + nested.indexOf(leaf), prefix.length + nested.length, leaf, 'PRAISE', 64, false]);
    assert.match(await evaluate(`${draftStatus}.textContent`), /分隔符/u);
    assert.equal(await evaluate(`${draftInput}.value`), '编辑草稿');
    const requestCount = await evaluate('window.actions.length');
    await deliverNested(prefix + nested.replace('子回复', '已更新'));
    assert.equal(await evaluate(`${draftInput}.value === '编辑草稿' && ${draftSubmit}.disabled && !${cardDraft}`), true);
    assert.match(await evaluate(`${draftStatus}.textContent`), /无法确认原评论/u);
    await evaluate(`${draftSubmit}.click()`);
    assert.equal(await evaluate('window.actions.length'), requestCount);
    await evaluate(`${draftCancel}.click()`);

    const duplicate = '{>>相同草稿目标<<}';
    await deliverNested(duplicate, true);
    await evaluate(`${editComment}.click()`);
    await setBody('不可提交到重复目标');
    await deliverNested(`${duplicate} ${duplicate}`);
    assert.equal(await evaluate(`${draftSubmit}.disabled && ${draftInput}.value === '不可提交到重复目标'`), true);
    await deliverNested(nested, true);
    assert.equal(await evaluate(`Boolean(${draftInput})`), false);
    await evaluate(`(${nestedEdit}).click(); window.commentWriteResult = 'unchanged'; ${draftSubmit}.click()`);
    await waitFor(`!${cardDraft} && !${trigger}.disabled`);
    assert.match(await evaluate("document.getElementById('edit-feedback').textContent"), /没有需要保存/u);

    await evaluate(`(${nestedReply}).click(); ${draftType}.value = 'ASK'; window.commentWriteResult = 'failed'`);
    await setBody('逐条回复');
    await evaluate(`${draftSubmit}.click()`);
    await waitFor(`window.commentWrite?.replyBody === '逐条回复' && !${draftSubmit}.disabled`);
    assert.equal(await evaluate(`${draftInput}.value === '逐条回复' && ${draftType}.value === 'ASK'`), true);
    assert.equal(await evaluate('window.commentWrite.replyTarget'), nested.indexOf(leaf));
    await evaluate(`window.commentWriteResult = 'done'; window.pauseCommentWrite = true; ${draftSubmit}.click()`);
    await waitFor("typeof window.finishCommentWrite === 'function'");
    await deliverNested(nested + '{>>rc-browser|末位||REPLY: 逐条回复<<}');
    assert.equal(await evaluate(`${draftInput}.value === '逐条回复' && ${draftSubmit}.disabled`), true);
    await evaluate('window.finishCommentWrite()');
    await waitFor(`!${draftInput} && !${trigger}.disabled`);
    assert.equal(await evaluate(`document.querySelectorAll('.reply-trigger[aria-expanded=true]').length`), 0);
    await evaluate("window.deliver({switched:true,blocks:[{id:'notes',type:'paragraph',text:'{==高亮==} {==锚==}{>>批注<<}'}]})");
    await waitFor("document.querySelectorAll('#items > li').length === 2");
    assert.equal(await evaluate("document.getElementById('reject-all').disabled && document.getElementById('accept-all').disabled && !document.querySelector('[data-op=change-accept]')"), true);
    await evaluate(`window.deliver({switched:true,blocks:[
      {id:'h',type:'h1',text:'# 合同'},
      {id:'mixed',type:'paragraph',text:'{++新++}{>>rc-approve|Ada||ASK[mid=m-root]: 根问题<<}{>>rc-approve|Bo||REPLY[mid=m-r;to=m-root;kind=PRAISE]: 隐藏回复<<} {--旧--} {~~前~>后~~} {==锚==}{>>批注<<} {==独立==} ~~{>>NOTE: 完成<<}~~'},
    ]})`);
    const addition = "document.querySelector('.item[data-kind=addition]')";
    const accept = `${addition}.querySelector('[data-op=change-accept]')`;
    assert.deepEqual(await evaluate(`[...${addition}.querySelectorAll('.item-number')].map(node => node.textContent)`), ['#1', '#2']);
    assert.equal(await evaluate(`${accept}.dataset.resolutionMode`), 'modify');
    await evaluate("window.commentDisplaySettings.resolutionMode = 'mark'; window.dispatchEvent(new Event('focus'))");
    await waitFor(`${accept}.dataset.resolutionMode === 'mark'`);
    assert.equal(await evaluate(`getComputedStyle(${accept}).borderTopStyle`), 'dashed');
    assert.match(await evaluate(`${accept}.getAttribute('aria-label')`), /标记模式/u);
    const rootResolve = `${addition}.querySelector('.comment-root [data-op=comment-resolve]')`;
    const replyResolve = `${addition}.querySelector('.thread-reply [data-op=comment-resolve]')`;
    await evaluate(`${rootResolve}.click()`);
    await waitFor(`!${rootResolve}.disabled`);
    const resolveShape = '(() => { const w = window.reviewRequest; return [w.decision,w.reviewAnchor,w.threadIndex,w.messageStart]; })()';
    assert.deepEqual(await evaluate(resolveShape), ['resolve', '{++新++}'.length, 0, '{++新++}'.length]);
    await evaluate(`${replyResolve}.click()`);
    await waitFor(`!${replyResolve}.disabled`);
    assert.deepEqual(await evaluate(resolveShape), ['resolve', '{++新++}'.length, 0, '{++新++}{>>rc-approve|Ada||ASK[mid=m-root]: 根问题<<}'.length]);
    const highlightResolve = "document.querySelector('[data-op=highlight-resolve]')";
    await evaluate(`${highlightResolve}.click()`);
    await waitFor(`!${highlightResolve}.disabled`);
    assert.equal(await evaluate("window.reviewRequest.decision === 'resolve' && !('threadIndex' in window.reviewRequest) && !('messageStart' in window.reviewRequest)"), true);
    const search = "document.getElementById('review-search')";
    const filterBy = filter => evaluate(`document.querySelector('[data-filter=${filter}]').click()`);
    await evaluate(`${addition}.querySelector('.reply-fold').open = false`);
    const beforeSearch = await evaluate('window.actions.length');
    const summary = await evaluate("document.getElementById('review-summary').textContent");
    await filterBy('comment');
    await evaluate(`${search}.value = '插入 合同 Ada 赞赏 隐藏回复'; ${search}.dispatchEvent(new Event('input'))`);
    await waitFor("document.getElementById('status').textContent === '找到 1 张卡片'");
    assert.equal(await evaluate(`Boolean(${addition}) && !${addition}.querySelector('.reply-fold').open`), true);
    assert.equal(await evaluate("document.getElementById('review-summary').textContent"), summary);
    assert.equal(await evaluate('window.actions.length'), beforeSearch);
    await evaluate("document.getElementById('clear-review-search').click()");
    assert.equal(await evaluate(`document.activeElement === ${search} && document.querySelector('[data-filter=comment]').getAttribute('aria-pressed') === 'true'`), true);
    await filterBy('handled');
    assert.equal(await evaluate("Boolean(document.querySelector('[data-op=comment-delete]')) && !document.querySelector('[data-op=comment-resolve], .card-edit, .reply-trigger, .reply-edit, .comment-type:is(select)')"), true);
    await filterBy('comment');
    await waitFor("!document.getElementById('reject-all').disabled");
    assert.equal(await evaluate(bulkOpen), false, 'document switch closes the bulk actions');
    await evaluate(`${moreButton}.click(); document.getElementById('reject-all').click()`);
    assert.match(await evaluate("document.getElementById('confirm-message').textContent"), /3 处待审阅修订.*高亮和批注会保留/u);
    await evaluate("window.exerciseBulkSelect = true; document.getElementById('confirm-ok').click()");
    await waitFor(`window.reviewRequest?.action === 'bulk-accept' && window.reviewRequest.decision === 'reject' && !${trigger}.disabled`);
    assert.deepEqual(await evaluate('window.reveals.at(-1)'), { blockId: 'h', from: 0, to: 1 });
    assert.match(await evaluate("document.getElementById('edit-feedback').textContent"), /已写入正文/u);
    await send('Emulation.clearDeviceMetricsOverride', {});
    await send('Emulation.setEmulatedMedia', { features: [] });

    await evaluate(`window.deliver({ switched: true, blocks: [
      { id: 'readable', type: 'paragraph', text: '{==可读高亮==}' },
      { id: 'missing', type: 'code_block', text: null },
    ] })`);
    await waitFor("document.querySelectorAll('#items > li').length === 1 && document.getElementById('status').textContent.includes('1 个文档块未提供源码')");
    assert.equal(await evaluate("[...document.querySelectorAll('[data-action]')].every(button => !button.disabled)"), true);
    assert.equal(await evaluate("document.querySelector('[data-op=change-accept]') === null"), true);
    assert.equal(await evaluate("document.getElementById('accept-all').disabled"), true);
    assert.equal(await evaluate("document.getElementById('edit-availability').textContent"), '');

    const diagnostics = "document.getElementById('diagnostics')";
    await evaluate("window.deliver({ blocks: [{ id: 'parse', type: 'paragraph', text: '{++未关闭' }] })");
    assert.equal(await evaluate(`${diagnostics}.hidden`), false);
    assert.match(await evaluate(`${diagnostics}.textContent`), /1 条解析提示.*标记不完整/su);
    assert.equal(await evaluate("document.querySelector('#items > li')"), null);

    const performanceDetails = "document.getElementById('performance-diagnostics')";
    const indexSummary = "document.getElementById('review-index-summary')";
    const indexTiming = "document.getElementById('review-timing').textContent";
    const renderTiming = "document.getElementById('review-render-timing').textContent";
    await evaluate("window.deliver({ blocks: [{ id: 'plain', type: 'paragraph', text: '普通正文' }] })");
    await waitFor(`${indexTiming}.startsWith('索引完成耗时')`);
    assert.equal(await evaluate("document.getElementById('status').textContent"), '当前文档没有审阅项。');
    assert.equal(await evaluate(`${performanceDetails}.hidden`), false);
    assert.equal(await evaluate(`${performanceDetails}.open`), false);
    assert.equal(await evaluate(`${indexSummary}.checkVisibility()`), false);
    await evaluate(`${performanceDetails}.querySelector('summary').click()`);
    assert.equal(await evaluate(`${indexSummary}.checkVisibility()`), true);
    assert.match(await evaluate(`${indexSummary}.textContent`), /^索引版本 \d+ · 1 块 · 识别 0 项$/u);
    assert.match(await evaluate(indexTiming), /^索引完成耗时 \d+ 毫秒$/u);
    assert.match(await evaluate(renderTiming), /^列表渲染 \d+ 毫秒 · 0 批 · 0 项$/u);

    // Instrument the browser's frame queue while keeping native DOM and keyboard events.
    await evaluate(`(() => {
      let frameId = 0;
      const pending = new Map();
      window.cancelledFrames = [];
      window.requestAnimationFrame = callback => { pending.set(++frameId, callback); return frameId; };
      window.cancelAnimationFrame = id => { if (pending.delete(id)) window.cancelledFrames.push(id); };
      window.flushFrame = () => {
        for (const [id, callback] of [...pending]) {
          pending.delete(id);
          callback(performance.now());
        }
      };
      window.pendingFrames = () => pending.size;
      window.deliverList = (label, count) => window.deliver({ blocks: [
        { id: 'large', type: 'paragraph', text: Array.from({ length: count }, (_, index) => '{++' + label + index + '++}').join(' ') },
      ] });
    })()`);
    const rendered = `document.querySelectorAll('#items > li').length`;
    await evaluate("window.deliverList('旧列表', 320)");
    await waitFor(`${rendered} === 80 && window.pendingFrames() === 1`);
    await evaluate("window.deliverList('最新列表', 250)");
    await waitFor(`${rendered} === 80 && window.pendingFrames() === 1`);
    assert.equal(await evaluate('window.cancelledFrames.length'), 1);
    assert.equal(await evaluate(`${performanceDetails}.open`), true);
    assert.match(await evaluate(`${indexSummary}.textContent`), /^索引版本 \d+ · 1 块 · 识别 250 项$/u);
    assert.match(await evaluate(indexTiming), /^首批卡片插入耗时 \d+ 毫秒$/u);
    assert.equal(await evaluate(renderTiming), '');
    for (const count of [160, 240, 250]) {
      await evaluate('window.flushFrame()');
      assert.equal(await evaluate(rendered), count);
    }
    assert.equal(await evaluate('window.pendingFrames()'), 0);
    assert.match(await evaluate(renderTiming), /^列表渲染 \d+ 毫秒 · 4 批 · 250 项$/u);
    const allText = await evaluate("Array.from(document.querySelectorAll('#items > li .new-text'), element => element.textContent)");
    assert.deepEqual(allText, Array.from({ length: 250 }, (_, index) => `最新列表${index}`));
    for (const fraction of [0.5, 1]) {
      const scroll = await evaluate(`(() => {
        const root = document.scrollingElement;
        root.scrollTop = (root.scrollHeight - root.clientHeight) * ${fraction};
        const dock = document.querySelector('.toolbar-dock').getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.tools button, #bulk-more, #review-search, .filters button')];
        return {
          scrolled: root.scrollTop > 0,
          docked: Math.abs(dock.top) < 1,
          reachable: buttons.filter(button => {
            const { left, top, width, height } = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          }).length,
        };
      })()`);
      assert.deepEqual(scroll, { scrolled: true, docked: true, reachable: 12 });
    }
    await evaluate(`document.querySelector('li[aria-label="定位第 249 项"]').focus()`);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      }
      if (await evaluate("document.activeElement.getAttribute('aria-label')") === '定位第 250 项') break;
    }
    assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), '定位第 250 项');

    await evaluate("window.deliverList('隐藏前', 160)");
    await waitFor(`${rendered} === 80 && window.pendingFrames() === 1`);
    await evaluate('window.pauseCapabilityRead = true');
    await waitFor("typeof window.finishCapabilityRead === 'function'");
    await evaluate(`window.oldDelivery = window.deliver;
      window.dispatchEvent(new Event('pagehide')); window.flushFrame();
      window.finishCapabilityRead({ capabilities: { 'G-CLIP': 'available' } });
      window.oldDelivery({ blocks: [{ id: 'late', type: 'paragraph', text: '{++旧回执++}' }] });`);
    assert.equal(await evaluate("document.getElementById('copy-clean').hidden"), true);
    assert.equal(await evaluate(rendered), 0);
    assert.equal(await evaluate(`${performanceDetails}.hidden`), true);
    assert.equal(await evaluate(`${indexSummary}.textContent`), '');
    assert.equal(await evaluate('window.pendingFrames()'), 0);
    assert.equal(await evaluate('window.cancelledFrames.length'), 2);
    assert.equal(await evaluate("typeof window.deliver"), 'undefined');
    assert.equal(await evaluate("sessionStorage.getItem('documentUnsubscriptions')"), '1');

    await evaluate("sessionStorage.setItem('testClipboard', '1'); delete document.body.dataset.browserTest; location.reload()");
    // Runtime.evaluate can briefly lose its context during navigation.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const { result } = await send('Runtime.evaluate', {
        expression: 'document.body?.dataset.browserTest', returnByValue: true,
      }).catch(() => ({}));
      if (result?.value === 'pass') break;
      assert.notEqual(result?.value, 'fail');
      await delay(50);
    }
    assert.equal(await evaluate('document.body.dataset.browserTest'), 'pass');
    assert.equal(await evaluate('window.documentSubscriptions'), 1);
    assert.equal(await evaluate("sessionStorage.getItem('documentUnsubscriptions')"), '1');
    await evaluate("window.deliver({ blocks: [{ id: 'fresh', type: 'paragraph', text: '{++重载后的正文++}' }] })");
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#items .new-text'), node => node.textContent)"), ['重载后的正文']);

    await evaluate(`(() => {
      window.copyWrites = [];
      for (const method of ['replaceRange', 'replaceDocument', 'insertMarkdown']) {
        window.typora.view[method] = (...args) => { window.copyWrites.push({ method, args }); };
      }
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText(text) {
          window.clipboardText = text;
          return new Promise((resolve, reject) => { window.finishCopy = resolve; window.failCopy = reject; });
        },
      } });
      window.copySource = text => window.deliver({ blocks: [{ id: 'copy-source', type: 'paragraph', text }] });
    })()`);
    const copy = "document.getElementById('copy-clean')";
    for (const text of ['', '~~{>>已处理评论<<}~~', '{--已删除--}']) {
      await evaluate(`window.copySource(${JSON.stringify(text)}); ${copy}.click()`);
      assert.equal(await evaluate(`${copy}.disabled`), true);
      assert.equal(await evaluate('typeof window.clipboardText'), 'undefined');
      if (text.includes('已处理')) {
        assert.doesNotMatch(await evaluate("document.querySelector('#items').textContent"), /已处理评论/u);
        await evaluate("document.querySelector('[data-filter=handled]').click()");
        assert.match(await evaluate("document.querySelector('#items').textContent"), /已处理评论/u);
        assert.equal(await evaluate("document.querySelector('#items :is(.reply-trigger, .inline-draft, [data-op=comment-resolve])')"), null);
        await evaluate("document.querySelector('[data-filter=all]').click()");
      }
    }
    await evaluate(`window.copySource('保留{++新增++}'); ${copy}.click()`);
    assert.equal(await evaluate('window.clipboardText'), '保留新增');
    assert.equal(await evaluate(`${copy}.disabled`), true);
    await evaluate("window.copySource('最新正文'); window.finishCopy()");
    await waitFor(`!${copy}.disabled`);
    assert.equal(await evaluate("document.getElementById('copy-feedback').textContent"), '');
    await evaluate(`${copy}.click(); window.finishCopy()`);
    assert.equal(await evaluate('window.clipboardText'), '最新正文');
    assert.match(await evaluate("document.getElementById('copy-feedback').textContent"), /已复制干净文本/u);
    await evaluate(`window.copySource('{==锚文==}{>>此评论应省略<<}'); ${copy}.click(); window.failCopy(new Error('denied'))`);
    assert.equal(await evaluate('window.clipboardText'), '锚文');
    assert.match(await evaluate("document.getElementById('copy-feedback').textContent"), /复制失败/u);
    await evaluate('window.deliver({ blocks: null })');
    assert.equal(await evaluate("document.getElementById('copy-feedback').textContent"), '');
    assert.equal(await evaluate(`${copy}.disabled`), true);
    assert.deepEqual(await evaluate('window.copyWrites'), []);

    const editorCss = await readFile(new URL('../src/theme/criticmarkup-review.css', import.meta.url), 'utf8');
    const { badges, sourceIncrements, footnoteEnabled, ordinaryFootnotes, footnoteSource, footnoteDisabled, criticAfterOptOut } =
      await evaluate(`(${editorBadgeStyles})(${JSON.stringify(editorCss)})`);
    const numberedMark = ['criticmarkup-review 1', 'counter(criticmarkup-review)'];
    const numberedComment = ['criticmarkup-review 1', 'counter(criticmarkup-review) " 💬"'];
    const continuation = ['none', '"💬"'];
    assert.deepEqual(badges, {
      highlight: numberedMark,
      anchored1: continuation, anchored2: continuation, anchored3: continuation,
      next: numberedMark,
      first: numberedComment, second: continuation, third: continuation,
      afterText: numberedComment, afterText2: continuation,
      deletion: numberedMark, afterDeletion: numberedComment,
      newParagraph: numberedComment, handled: ['none', 'none'], afterHandled: numberedComment,
      editing: ['criticmarkup-review 1', 'none'], afterEditing: continuation,
      editingContinuation: ['none', 'none'],
    });
    assert.ok(sourceIncrements.every(increment => increment === 'none'));
    assert.deepEqual(footnoteEnabled, [...numberedMark, '"💬"', 'inset(50%)', 0]);
    assert.deepEqual(footnoteSource, ['none', 'none', 'none', 'none', 0]);
    assert.deepEqual(footnoteDisabled, footnoteSource);
    assert.deepEqual(ordinaryFootnotes, Array.from({ length: 4 }, () => ['none', 'none']));
    assert.equal(criticAfterOptOut, '"💬"');

    const reviewStyles = await Promise.all(['../src/theme/criticmarkup-native-panel.css', '../src/experiments/native-review/prototype.css']
      .map(path => readFile(new URL(path, import.meta.url), 'utf8')));
    const nativeLayout = await evaluate(`(() => {
      const style = document.createElement('style');
      style.textContent = '.wb-attachments-row-action{width:22px;border:0;background:transparent;opacity:0}.wb-attachments-row-action:focus-visible{opacity:1}' + ${JSON.stringify(reviewStyles.join('\n'))};
      const shell = document.createElement('div');
      shell.className = 'wb-detail-tab-view';
      shell.dataset.detailTab = 'review';
      shell.style.width = '260px';
      const message = '<span class="cm-native-comment-message"><span class="cm-native-comment-body">评论</span></span>';
      const buttons = '<span class="cm-native-reply-actions"><span class="wb-review-actions"><button aria-label="回复"><svg class="cm-native-review-icon"></svg></button></span></span>';
      shell.innerHTML = '<div class="wb-review"><div class="wb-review-row">' +
        '<div class="cm-native-review-heading">脚注批注</div><span class="wb-review-actions cm-native-review-readonly">只读</span>' +
        '<ul class="cm-native-comment-reply-list"><li><div class="cm-native-comment-thread">' + message + '</div>' + buttons + '</li></ul>' +
        '<ol class="cm-native-comment-reply-list"><li>' + message + buttons + '</li></ol></div>' +
        '<div class="wb-review-row" data-kind="comment" data-highlight-comment>' +
        '<span class="wb-review-text"><mark>高亮原文</mark></span><span class="wb-review-comment">评论</span></div>' +
        '<div class="wb-review-row"><span class="wb-review-actions">' +
        '<button class="wb-attachments-row-action" data-resolution-mode="modify">✓</button>' +
        '<button class="wb-attachments-row-action" data-resolution-mode="mark">×</button></span></div></div>';
      document.head.append(style);
      document.body.append(shell);
      try {
        const rows = [...shell.querySelectorAll('li')].map(row => {
          const text = row.querySelector('.cm-native-comment-body').getBoundingClientRect();
          const icon = row.querySelector('button').getBoundingClientRect();
          return { besideText: icon.left >= text.right && icon.top < text.bottom && text.top < icon.bottom,
            iconWidth: icon.width, background: getComputedStyle(row).backgroundColor };
        });
        const resolutionBorders = [...shell.querySelectorAll('[data-resolution-mode]')].map(button => getComputedStyle(button).borderTopStyle);
        const preview = shell.querySelector('[data-highlight-comment] .wb-review-text');
        return { rows, resolutionBorders, previewBorder: getComputedStyle(preview).borderTopStyle,
          badgeArea: getComputedStyle(shell.querySelector('.cm-native-review-readonly')).gridArea };
      } finally {
        style.remove();
        shell.remove();
      }
    })()`);
    assert.deepEqual(nativeLayout.rows[0], nativeLayout.rows[1]);
    assert.equal(nativeLayout.rows[0].besideText, true);
    assert.equal(nativeLayout.rows[0].iconWidth, 22);
    assert.equal(nativeLayout.badgeArea, 'actions');
    assert.deepEqual(nativeLayout.resolutionBorders, ['none', 'dashed']);
    assert.equal(nativeLayout.previewBorder, 'none');

    const bridge = await bridgeSource();
    await evaluate(`(() => {
      const prototype = ${bridge};
      const svgNS = 'http://www.w3.org/2000/svg';
      function element(tag, props) {
        const node = ['svg', 'path'].includes(tag) ? document.createElementNS(svgNS, tag) : document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
          if (key === 'children') node.append(...[value].flat().filter(Boolean));
          else if (key === 'value') node.value = value;
          else if (key === 'onChange') node.addEventListener('input', value);
          else if (key === 'onClick') node.addEventListener('click', value);
          else node.setAttribute(key === 'className' ? 'class' : key, value);
        }
        return node;
      }
      const style = document.createElement('style');
      style.textContent = ${JSON.stringify(reviewStyles.join('\n'))};
      const shell = document.createElement('div');
      shell.className = 'wb-detail-tab-view';
      shell.dataset.detailTab = 'review';
      const review = element('div', { className: 'wb-review' });
      const controls = prototype.renderNativeReviewSearch({ jsx: element, jsxs: element }, () => '审阅', '旧', 'all',
        query => { window.nativeQuery = query; controls.querySelector('input').value = query; },
        filter => { window.nativeFilter = filter; });
      document.head.append(style);
      document.body.append(shell);
      shell.append(review);
      review.append(element('div', { className: 'cm-native-review-dock', children: controls }));
      window.nativeSearchLayout = (width, theme) => {
        shell.style.width = width + 'px';
        document.documentElement.dataset.appearance = theme;
        const edges = shell.getBoundingClientRect();
        const buttons = [...controls.querySelectorAll('[data-filter]')];
        const boxes = [controls.querySelector('input'), ...buttons].map(node => node.getBoundingClientRect());
        return { fits: boxes.every(box => box.left >= edges.left && box.right <= edges.right),
          rows: new Set(boxes.slice(1).map(box => box.top)).size,
          color: getComputedStyle(buttons[0]).color, background: getComputedStyle(controls.parentElement).backgroundColor };
      };
      controls.querySelector('input').focus();
      controls.querySelector('input').select();
    })()`);
    const narrowSearch = await evaluate("window.nativeSearchLayout(260, 'light')");
    const wideSearch = await evaluate("window.nativeSearchLayout(500, 'light')");
    const darkSearch = await evaluate("window.nativeSearchLayout(260, 'dark')");
    assert(narrowSearch.fits && narrowSearch.rows > 1);
    assert(wideSearch.fits && wideSearch.rows === 1);
    assert(darkSearch.fits && darkSearch.color !== narrowSearch.color && darkSearch.background !== narrowSearch.background);
    await send('Input.imeSetComposition', { text: '付', selectionStart: 1, selectionEnd: 1 });
    await send('Input.insertText', { text: '付款' });
    assert.equal(await evaluate('window.nativeQuery'), '付款');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), '清除搜索');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate('window.nativeQuery'), '');
    assert.equal(await evaluate('document.activeElement.type'), 'search');
    await evaluate("document.querySelector('.cm-native-review-filters [data-filter=all]').focus()");
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate('window.nativeFilter'), 'revision');
  } finally {
    socket.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
    socket.close();
  }
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/views/index.html';
  const browser = spawn(chrome, [
    '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile, '--remote-debugging-port=0', url,
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const timeout = setTimeout(() => browser.kill(), 20000);
  const exited = new Promise(resolve => {
    browser.once('error', error => resolve({ error }));
    browser.once('close', code => resolve({ code }));
  });
  try {
    await verifyPanel(url);
    const { code, error } = await exited;
    if (error) throw error;
    assert.equal(code, 0, 'Chromium exited unsuccessfully');
    console.log('Panel smoke test passed in Chromium, including inline forms, bulk confirmation and long-list lifecycle.');
  } finally {
    if (browser.exitCode === null) {
      browser.kill();
      await exited;
    }
    clearTimeout(timeout);
  }
} finally {
  server.close();
  // mkdtemp created this dedicated profile as a direct child of the temporary directory.
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
