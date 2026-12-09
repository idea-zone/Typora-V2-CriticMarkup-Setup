import { formatCommentTime, commentTimeFormats } from './comment-time.js';
import { commentAvatar, commentTypePicker, createInlineDraft, element, iconButton, panelIcon } from './panel-draft.js';
import { itemOps } from './panel-ops.js';
import { matchesApprovalFilter, matchesReviewSearch, projectApprovalCards, reviewSearchTerms } from './panel-query.js';
import { commentDisplayGroups, panelReplyBranches, reviewLocateHandlers } from './panel-thread.js';
import { isReadOnlyCommentItem } from './tokens.js';
import { editMessages } from './edit.js';

const labels = { addition: '新增', deletion: '删除', substitution: '替换', comment: '评论', highlight: '高亮' };
const typeIcons = { addition: 'plus', deletion: 'minus', substitution: 'replace', comment: 'message-square', highlight: 'highlighter' };
const states = {
  waiting: '等待当前文档…', indexing: '正在读取审阅项…', unavailable: '当前文档不可读取。',
  'no-document': '没有打开的文档。', empty: '当前文档没有审阅项。', 'filter-empty': '当前筛选没有审阅项。',
};
const locationMessages = {
  block: '已定位到段落', exact: '已定位到原文',
  unavailable: '文档位置已变化或不可用，请刷新后重试。', unsupported: '此 Typora 构建暂无法安全跳转到原文。',
};
const diagnosticLabels = {
  INVALID_MARKER: '标记不完整或范围冲突', INVALID_METADATA: '评论元数据无效',
  FOOTNOTE_MISSING: '脚注定义缺失', FOOTNOTE_AMBIGUOUS: '脚注定义重复', THREAD_INVALID: '评论线程结构无效',
};
const commentDraftConflict = '暂时无法确认原评论。草稿仍可查看和复制。';
const editTypeFor = message => (message.type === 'REPLY' ? message.replyCategory : message.type) ?? '';
export const threadCanReply = ({ first, replies }) => !first.reviewWrapped && !replies.some(reply => reply.reviewWrapped);

function bindLocate(node, label, activate) {
  const { tabIndex, onClick, onKeyDown } = reviewLocateHandlers(activate);
  node.dataset.reviewLocate = '';
  node.tabIndex = tabIndex;
  node.setAttribute('aria-label', label);
  node.addEventListener('click', onClick);
  node.addEventListener('keydown', onKeyDown);
}

export function createPanel(locate, { actionsEnabled, writesBusy, dispatchAction, captureDraft, resolveDraft, replyDefaults, onIndex }) {
  const list = document.getElementById('items');
  const status = document.getElementById('status');
  const summary = document.getElementById('review-summary');
  const search = document.getElementById('review-search');
  const clearSearch = document.getElementById('clear-review-search');
  const performanceDiagnostics = document.getElementById('performance-diagnostics');
  const indexSummary = document.getElementById('review-index-summary');
  const timing = document.getElementById('review-timing');
  const indexYields = document.getElementById('review-index-yields');
  const renderTiming = document.getElementById('review-render-timing');
  const diagnostics = document.getElementById('diagnostics');
  const buttons = [...document.querySelectorAll('[data-filter]')];
  const draftShelf = document.getElementById('comment-draft-shelf');
  let queryTimer;
  let filter = 'all';
  let ready = null;
  let location;
  let paint = 0;
  let paintFrame;
  let itemLines = new Map();
  const renderedLines = new Map();
  const collapsed = new Set();
  let messageDraft;
  let actionsBusy = false;
  let timeFormats = commentTimeFormats();
  let resolutionMode = 'modify';

  function moveDraft(container) {
    const { form } = messageDraft.editor;
    if (form.parentNode === container) return;
    const focused = form.contains(document.activeElement) ? document.activeElement : null;
    container.append(form);
    if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  function parkMessageDraft() {
    if (!messageDraft) return;
    messageDraft.trigger?.setAttribute('aria-expanded', 'false');
    messageDraft.mount = undefined;
    moveDraft(draftShelf);
  }

  function mountMessageDraft() {
    const mount = messageDraft?.mount;
    if (!mount?.container.isConnected) return;
    messageDraft.trigger = mount.trigger;
    mount.trigger.setAttribute('aria-expanded', 'true');
    moveDraft(mount.container);
  }

  function closeMessageDraft(restoreFocus = false) {
    if (!messageDraft) return;
    const { editor, trigger } = messageDraft;
    const active = document.activeElement;
    const restore = restoreFocus && (editor.form.contains(active) || active === document.body);
    messageDraft = undefined;
    trigger?.setAttribute('aria-expanded', 'false');
    editor.form.remove();
    if (restore) (trigger?.isConnected && !trigger.disabled ? trigger : search).focus({ preventScroll: true });
  }

  function refreshMessageDraft(rebind = false) {
    const draft = messageDraft;
    if (!draft) return;
    if (rebind) draft.target = resolveDraft(draft.origin);
    const conflict = ready ? commentDraftConflict : '正在确认原评论…';
    const busy = writesBusy();
    let message = draft.error;
    if (draft.sending) message = '';
    else if (!draft.target) message = conflict;
    else if (busy) message = editMessages.busy;
    draft.editor.setState({ pending: draft.sending, blocked: !draft.target || busy, message });
  }

  function beginMessageDraft({ item, threadIndex, replyIndex, op, label, trigger, container, message }) {
    if (!trigger.isConnected || trigger.disabled || messageDraft?.sending) return;
    if (messageDraft?.trigger === trigger) {
      closeMessageDraft(true);
      return;
    }
    const origin = captureDraft({ item, threadIndex, replyIndex, op });
    const target = origin && resolveDraft(origin);
    if (!target) return;
    closeMessageDraft();
    const editing = op !== 'comment-inline-reply';
    const defaults = editing ? { author: message.author?.trim() || '未知作者', type: editTypeFor(message) } : replyDefaults();
    const editor = createInlineDraft({
      ...defaults, kind: editing ? 'edit' : 'reply', label,
      reply: !editing || message.type === 'REPLY', body: editing ? message.body : '',
      cancel: () => closeMessageDraft(true),
      async submit(values) {
        const target = resolveDraft(origin);
        if (!target || messageDraft !== draft) {
          refreshMessageDraft(true);
          return;
        }
        draft.sending = true;
        draft.error = '';
        refreshMessageDraft();
        let code;
        try { code = await dispatchAction(op, { ...target, ...values }); }
        catch { code = 'failed'; }
        if (messageDraft !== draft) return;
        if (code === 'done' || code === 'unchanged') closeMessageDraft(true);
        else {
          draft.sending = false;
          draft.error = editMessages[code] ?? editMessages.failed;
          refreshMessageDraft(true);
        }
      },
    });
    const draft = { origin, target, editor, trigger, mount: { container, trigger } };
    messageDraft = draft;
    mountMessageDraft();
    refreshMessageDraft();
    editor.input.focus();
  }

  function draftTrigger(params, className, icon, title) {
    const { item, threadIndex, replyIndex, op, label, container } = params;
    const trigger = iconButton(className, icon, label, title);
    trigger.dataset.op = op;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.disabled = !actionsEnabled(op);
    trigger.addEventListener('click', () => beginMessageDraft({ ...params, trigger }));
    const target = messageDraft?.target;
    if (target?.item === item && target.threadIndex === threadIndex && target.replyIndex === replyIndex &&
        messageDraft.origin.op === op) messageDraft.mount = { container, trigger };
    return trigger;
  }

  function setWriteAvailability(control, op) {
    control.dataset.writeAction = op;
    control.disabled = writesBusy() || !actionsEnabled(op);
  }

  function refreshActions() {
    const busy = writesBusy();
    if (actionsBusy !== busy) {
      actionsBusy = busy;
      for (const control of list.querySelectorAll('[data-write-action]')) {
        control.disabled = busy || !actionsEnabled(control.dataset.writeAction);
      }
    }
    refreshMessageDraft();
  }

  function commentMessage(item, threadIndex, replyIndex, container, { attachedNumber, readOnly, canReply, remove }) {
    const thread = item.threads[threadIndex];
    const isReply = replyIndex >= 0;
    const comment = isReply ? thread.replies[replyIndex] : thread.first;
    const message = element('div', comment.reviewWrapped ? 'comment-message comment-handled' : 'comment-message');
    const meta = element('div', 'comment-meta');
    if (attachedNumber) {
      const number = element('span', 'item-number attached-number', `#${item.viewNumber}`);
      number.title = '批注编号';
      meta.append(number);
    }
    if (comment.author) meta.append(commentAvatar(comment.author.trim()), element('span', 'comment-author', comment.author));
    if (comment.date?.trim()) {
      const time = element('time', 'comment-time', formatCommentTime(comment.date, timeFormats));
      time.title = comment.date.trim();
      meta.append(time);
    }
    const type = editTypeFor(comment);
    const targetLabel = isReply ? `第 ${item.viewNumber} 项第 ${replyIndex + 1} 条回复`
      : item.threads.length > 1 ? `第 ${item.viewNumber} 项第 ${threadIndex + 1} 条评论` : `第 ${item.viewNumber} 项评论`;
    const canEdit = filter !== 'handled' && !readOnly && !comment.reviewWrapped;
    const actions = element('div', 'reply-actions');
    if (canEdit) {
      const feedback = element('p', 'inline-reply-status');
      feedback.setAttribute('role', 'status');
      const select = commentTypePicker(`${targetLabel}类型`, type, 'comment-type');
      setWriteAvailability(select, 'comment-type');
      select.addEventListener('change', async () => {
        const chosen = select.value;
        select.value = type;
        if (select.disabled || chosen === type) return;
        const code = await dispatchAction('comment-type', { item, comment, type: chosen });
        feedback.textContent = code === 'done' || code === 'unchanged' ? '' : editMessages[code] ?? editMessages.failed;
      });
      meta.append(select);
      message.append(feedback);
      const params = { item, threadIndex, replyIndex, container, message: comment };
      if (canReply) actions.append(draftTrigger({ ...params,
        op: 'comment-inline-reply', label: `回复${targetLabel}` }, 'reply-trigger', 'reply', '回复'));
      actions.append(draftTrigger({ ...params, op: isReply ? 'comment-edit-reply' : 'comment-edit',
        label: `编辑${targetLabel}` }, isReply ? 'reply-edit' : 'card-edit', 'pencil', '编辑'));
      actions.append(decisionButton({ id: 'comment-resolve', label: '解决', aria: `解决${targetLabel}` },
        { item, threadIndex, messageStart: comment.range.start }));
    } else if (type) {
      const badge = element('span', 'comment-type', type);
      badge.dataset.type = type;
      meta.append(badge);
    }
    if (!isReply && remove) {
      actions.append(decisionButton({ ...remove, aria: `删除${targetLabel}${thread.replies.length ? '线程' : ''}` },
        { item, ...(item.threads.length > 1 && { threadIndex }) }));
    }
    const header = element('div', 'reply-header');
    header.append(meta, actions);
    message.prepend(header, element('p', 'comment-text', comment.body));
    return message;
  }

  function locateAt(item, feedback, row, reply) {
    if (location) {
      location.feedback.textContent = '';
      location.row.removeAttribute('data-located');
    }
    location = { feedback, row };
    void locate(item.id, reply);
  }

  function commentControl(item, index, { relation, replies = [], attached = false, readOnly, remove }) {
    const thread = item.threads[index];
    const comment = thread.first;
    const options = { readOnly, remove, canReply: !readOnly && threadCanReply(thread) };
    const label = relation ?? (item.comments.length === 1 ? '评论' : '评论 ' + (index + 1));
    const id = 'comment-' + item.viewNumber + '-' + index + (item.reviewWrapped ? '-handled' : '');
    const button = iconButton('comment-icon', 'message-square', label);
    button.setAttribute('aria-controls', id);
    const container = element('div', 'comment-thread');
    const details = element('div', 'comment-content');
    details.id = id;
    const threadFeedback = element('p', 'location-feedback');
    threadFeedback.setAttribute('role', 'status');
    if (attached || item.anchorIsHighlight || item.threads.length > 1) {
      bindLocate(container, `定位第 ${index + 1} 条批注`, () => locateAt(item, threadFeedback, container, comment));
    }
    container.append(button, details, threadFeedback);

    function update() {
      const isOpen = !collapsed.has(id);
      const name = (isOpen ? '收回' : '展开') + '第 ' + item.viewNumber + ' 项' + label;
      button.setAttribute('aria-expanded', String(isOpen));
      button.setAttribute('aria-label', name);
      button.title = name;
      details.hidden = !isOpen;
      if (messageDraft && details.contains(messageDraft.editor.form)) parkMessageDraft();
      details.replaceChildren();
      if (!isOpen) return;
      const root = element('div', 'comment-root');
      const first = commentMessage(item, index, -1, root, { ...options, attachedNumber: attached });
      first.tabIndex = -1;
      root.append(first);
      details.append(root);
      if (thread.replies.length || replies.length) {
        const fold = element('details', 'reply-fold');
        const repliesId = `${id}-replies`;
        fold.open = !collapsed.has(repliesId);
        fold.addEventListener('toggle', () => {
          if (fold.open) collapsed.delete(repliesId);
          else collapsed.add(repliesId);
        });
        const count = thread.replies.length + replies.length;
        fold.append(element('summary', '', thread.replies.length ? `${count} 条回复` : `${count} 条对首条批注的回复`));
        const list = element('ol', 'thread-replies');
        const messages = [thread.first, ...thread.replies];
        const destinations = new Map([[0, first]]);
        for (const { replyIndex, reply, depth, parent } of panelReplyBranches(thread.first, thread.replies)) {
          const row = element('li', 'thread-reply');
          row.dataset.replyDepth = depth;
          destinations.set(replyIndex + 1, row);
          const message = commentMessage(item, index, replyIndex, row, options);
          if (parent !== null) {
            const target = messages[parent];
            const label = parent === 0 ? '原批注' : `第 ${parent} 条回复`;
            const reference = element('button', 'reply-reference', `回复 ${label}${target.author ? ` · ${target.author}` : ''}`);
            reference.type = 'button';
            reference.title = target.body;
            reference.addEventListener('click', () => {
              const destination = destinations.get(parent);
              destination?.focus({ preventScroll: true });
              destination?.scrollIntoView({ block: 'nearest' });
            });
            message.querySelector('.comment-text').before(reference);
          }
          const feedback = element('p', 'location-feedback');
          feedback.setAttribute('role', 'status');
          bindLocate(row, `定位第 ${item.viewNumber} 项第 ${replyIndex + 1} 条回复`, () => locateAt(item, feedback, row, reply));
          row.append(message, feedback);
          list.append(row);
        }
        for (const threadIndex of replies) {
          const row = element('li');
          row.append(commentControl(item, threadIndex, { relation: '回复首条批注', readOnly, remove }));
          list.append(row);
        }
        fold.append(list);
        details.append(fold);
      }
      mountMessageDraft();
    }
    button.addEventListener('click', () => {
      if (collapsed.has(id)) collapsed.delete(id);
      else collapsed.add(id);
      update();
    });
    update();
    return container;
  }

  function setDecisionMode(button) {
    button.dataset.resolutionMode = resolutionMode;
    const mode = resolutionMode === 'mark' ? '标记' : '修改';
    button.setAttribute('aria-label', `${button.dataset.decisionLabel}（${mode}模式）`);
    button.title = `${button.dataset.decisionTitle}（${mode}模式）`;
  }

  function decisionButton(op, payload) {
    const icon = op.id.endsWith('-delete') ? 'trash' : op.id.endsWith('-reject') ? 'x' : 'check';
    const button = iconButton('card-decision', icon, op.aria, op.label);
    button.dataset.op = op.id;
    if (op.id.startsWith('change-')) {
      button.dataset.decisionLabel = op.aria;
      button.dataset.decisionTitle = op.label;
      setDecisionMode(button);
    }
    setWriteAvailability(button, op.id);
    button.addEventListener('click', () => void dispatchAction(op.id, payload));
    return button;
  }

  function card({ item, threads, attached }) {
    const row = element('li', 'item');
    const { kind } = item;
    row.dataset.kind = kind;
    if (kind === 'comment' && item.anchorText !== undefined) row.dataset.highlightComment = '';
    const header = element('div', 'item-header');
    const heading = element('div', 'item-heading');
    const label = element('span', 'item-label', labels[kind]);
    label.prepend(panelIcon(typeIcons[kind]));
    const line = element('span', 'item-line', itemLines.has(item.id) ? `第 ${itemLines.get(item.id)} 行` : '');
    const lineNodes = renderedLines.get(item.id) ?? [];
    lineNodes.push(line);
    renderedLines.set(item.id, lineNodes);
    heading.append(element('span', 'item-number', `#${item.viewNumber}`), label, line);
    const controls = element('div', 'controls');
    header.append(heading, controls);
    if (item.section) header.append(element('span', 'item-section', item.section));
    if (filter === 'handled') header.append(element('span', 'review-flag', '已处理'));
    const commentItem = attached?.item ?? item;
    const readOnly = isReadOnlyCommentItem(commentItem);
    if (readOnly) {
      let reason = '该评论格式仅供查看';
      if (commentItem.threadInvalid) reason = '评论线程结构无效';
      else if (commentItem.comments.some(comment => comment.metadataInvalid)) reason = '评论元数据无效';
      header.append(element('span', 'review-flag', `只读 · ${reason}`));
    }
    if (kind !== 'comment') {
      for (const op of itemOps(item)) controls.append(decisionButton(op, item));
    }
    const feedback = element('p', 'location-feedback');
    feedback.setAttribute('role', 'status');
    const target = kind === 'comment' && !item.anchorIsHighlight && threads[0] > 0 ? item.threads[threads[0]].first : undefined;
    bindLocate(row, `定位第 ${item.viewNumber} 项`, () => locateAt(item, feedback, row, target));
    row.append(header, feedback);
    if (item.anchorText !== undefined) row.append(element('p', 'review-quote', item.anchorText));
    const paired = kind === 'substitution' && item.oldText !== undefined && item.newText !== undefined;
    const revisions = paired ? element('div', 'revision-pair') : row;
    for (const [text, tone] of [[item.oldText, 'old'], [item.newText, 'new']]) {
      if (text === undefined) continue;
      if (paired && tone === 'new') {
        const arrow = element('span', 'revision-arrow', '→');
        arrow.setAttribute('aria-hidden', 'true');
        revisions.append(arrow);
      }
      const diff = element('p', `diff-content diff-${tone} ${tone}-text`);
      diff.append(element(tone === 'old' ? 'del' : 'ins', 'diff-text', text));
      revisions.append(diff);
    }
    if (paired) row.append(revisions);
    const remove = commentItem.kind === 'comment' && itemOps(commentItem).find(({ id }) => id === 'comment-delete');
    if (attached) row.append(commentControl(attached.item, attached.threadIndex, { attached: true, readOnly, remove }));
    if (threads.length) {
      const shown = new Set(threads);
      for (const { indexes, highlight } of commentDisplayGroups(item, { groupAdjacentThreads: true })) {
        const [head, ...rest] = indexes.filter(index => shown.has(index));
        if (head === undefined) continue;
        if (highlight) {
          for (const index of [head, ...rest]) row.append(commentControl(item, index, { relation: '对高亮的批注', readOnly, remove }));
        } else row.append(commentControl(item, head, { replies: rest, readOnly, remove }));
      }
    }
    return row;
  }

  function resetSearch() {
    clearTimeout(queryTimer);
    search.value = '';
    clearSearch.hidden = true;
  }

  function stopPainting() {
    paint += 1;
    if (paintFrame !== undefined) cancelAnimationFrame(paintFrame);
    paintFrame = undefined;
  }

  function render() {
    stopPainting();
    const version = paint;
    const started = performance.now();
    let batches = 0;
    renderTiming.textContent = '';
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    const cards = projectApprovalCards(ready?.items ?? [], filter);
    const terms = reviewSearchTerms(search.value);
    const visible = cards.filter(card => matchesApprovalFilter(card, filter) && matchesReviewSearch(card, terms, filter));
    renderedLines.clear();
    location = undefined;
    parkMessageDraft();
    refreshMessageDraft(true);
    list.replaceChildren();
    const listState = terms.length ? (visible.length ? `找到 ${visible.length} 张卡片` : '没有匹配的审阅项。')
      : !cards.length && filter === 'all' ? states.empty : !visible.length ? states['filter-empty'] : '';
    const partial = ready?.missingSource ? `有 ${ready.missingSource} 个文档块未提供源码。` : '';
    status.textContent = [partial, listState].filter(Boolean).join(' ');
    function appendBatch(start) {
      if (version !== paint) return;
      paintFrame = undefined;
      const end = Math.min(start + 80, visible.length);
      const fragment = document.createDocumentFragment();
      for (let offset = start; offset < end; offset += 1) fragment.append(card(visible[offset]));
      list.append(fragment);
      mountMessageDraft();
      if (end > start) batches += 1;
      if (end < visible.length) paintFrame = requestAnimationFrame(() => appendBatch(end));
      else {
        const elapsed = Math.round(performance.now() - started);
        renderTiming.textContent = `列表渲染 ${elapsed} 毫秒 · ${batches} 批 · ${visible.length} 项`;
      }
    }
    appendBatch(0);
  }

  for (const button of buttons) {
    button.disabled = true;
    button.addEventListener('click', () => {
      filter = button.dataset.filter;
      render();
    });
  }
  search.addEventListener('input', () => {
    clearTimeout(queryTimer);
    clearSearch.hidden = !search.value;
    if (ready) queryTimer = setTimeout(render, 120);
  });
  clearSearch.addEventListener('click', () => {
    resetSearch();
    search.focus();
    if (ready) render();
  });

  return {
    status(state, switched) {
      stopPainting();
      ready = null;
      collapsed.clear();
      location = undefined;
      itemLines = new Map();
      renderedLines.clear();
      if (switched || state === 'waiting' || state === 'no-document') closeMessageDraft();
      else {
        parkMessageDraft();
        refreshMessageDraft(true);
      }
      clearTimeout(queryTimer);
      search.disabled = true;
      if (switched || state === 'no-document') resetSearch();
      if (switched || state === 'no-document') filter = 'all';
      for (const button of buttons) {
        button.disabled = true;
        button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
      }
      list.replaceChildren();
      diagnostics.hidden = true;
      diagnostics.open = false;
      diagnostics.querySelector('ul').replaceChildren();
      performanceDiagnostics.hidden = true;
      indexSummary.textContent = '';
      timing.textContent = '';
      indexYields.textContent = '';
      renderTiming.textContent = '';
      summary.textContent = states[state];
      status.textContent = '';
    },
    index(index, switched, snapshot) {
      ready = index;
      if (switched) {
        filter = 'all';
        resetSearch();
      }
      search.disabled = false;
      let revisions = 0;
      let notes = 0;
      for (const item of index.items) {
        if (item.reviewWrapped) continue;
        if (item.kind === 'comment' || item.kind === 'highlight') notes += 1;
        else revisions += 1;
      }
      summary.textContent = `${revisions} 处修改 · ${notes} 条批注`;
      list.style.setProperty('--item-number-width', `${Math.max(3, String(index.items.length).length + 1)}ch`);
      for (const button of buttons) button.disabled = false;
      const counts = new Map();
      for (const { code } of index.diagnostics) counts.set(code, (counts.get(code) ?? 0) + 1);
      diagnostics.hidden = counts.size === 0;
      diagnostics.querySelector('summary').textContent = index.diagnostics.length + ' 条解析提示';
      diagnostics.querySelector('ul').replaceChildren(...[...counts].map(([code, count]) =>
        element('li', '', (diagnosticLabels[code] ?? code) + ' ' + count)));
      render();
      onIndex(index, snapshot);
    },
    setSettings(settings, mode) {
      timeFormats = commentTimeFormats(settings);
      const now = new Date();
      for (const time of list.querySelectorAll('.comment-time')) {
        time.textContent = formatCommentTime(time.title, timeFormats, now);
      }
      if (mode !== resolutionMode) {
        resolutionMode = mode;
        for (const button of list.querySelectorAll('[data-resolution-mode]')) setDecisionMode(button);
      }
    },
    setLines(index, lines) {
      if (ready !== index) return;
      itemLines = lines;
      for (const [id, nodes] of renderedLines) {
        const line = lines.get(id);
        if (line !== undefined) for (const node of nodes) node.textContent = `第 ${line} 行`;
      }
    },
    location(state) {
      if (!location) return;
      location.feedback.textContent = locationMessages[state];
      location.row.toggleAttribute('data-located', state === 'exact' || state === 'block');
    },
    timing({ revision, milliseconds, indexMilliseconds, blocks, items, yields }) {
      indexSummary.textContent = `索引版本 ${revision} · ${blocks} 块 · 识别 ${items} 项`;
      timing.textContent = list.childElementCount
        ? `首批卡片插入耗时 ${milliseconds} 毫秒`
        : `索引完成耗时 ${indexMilliseconds} 毫秒`;
      indexYields.textContent = `索引让出 ${yields} 次`;
      performanceDiagnostics.hidden = false;
    },
    refreshActions,
    snapshot: () => ready,
  };
}
