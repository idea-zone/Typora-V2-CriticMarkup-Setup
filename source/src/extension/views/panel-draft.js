import { commentTypeLabels } from './panel-query.js';
import { SELECTABLE_TYPE_TAGS } from './thread.js';

export function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

export function panelIcon(name) {
  const icon = element('span', 'panel-icon');
  icon.dataset.icon = name;
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

export function iconButton(className, icon, label, title = label) {
  const button = element('button', className);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', label);
  button.append(panelIcon(icon));
  return button;
}

export function commentAvatar(author) {
  const avatar = element('span', 'comment-avatar', Array.from(author)[0]);
  avatar.setAttribute('aria-hidden', 'true');
  return avatar;
}

export function commentTypePicker(label, type, className) {
  const select = element('select', className);
  select.setAttribute('aria-label', label);
  const types = SELECTABLE_TYPE_TAGS.includes(type) ? SELECTABLE_TYPE_TAGS : [type, ...SELECTABLE_TYPE_TAGS];
  for (const key of types) {
    const label = Object.hasOwn(commentTypeLabels, key) ? `${commentTypeLabels[key]} (${key})` : key || '未分类';
    const option = element('option', '', label);
    option.value = key;
    select.append(option);
  }
  select.value = type;
  select.dataset.type = type;
  return select;
}

const captions = {
  comment: { title: '添加评论', field: '评论正文', cancel: '取消评论', icon: 'send' },
  reply: { title: '发送回复', field: '回复正文', cancel: '取消回复', icon: 'send' },
  edit: { title: '保存编辑', field: '编辑正文', cancel: '取消编辑', icon: 'check' },
  substitution: { title: '确认替换', field: '替换后的内容', cancel: '取消替换', icon: 'check' },
};

export function createInlineDraft({ kind, author, type, body = '', original, reply = false, label, submit, cancel }) {
  const { title, field, cancel: cancelLabel, icon } = captions[kind];
  const form = element('form', kind === 'reply' ? 'inline-draft inline-reply' : 'inline-draft');
  form.dataset.draftKind = kind;
  form.setAttribute('aria-label', label ?? title);
  const header = element('div', 'draft-header');
  const dismiss = iconButton('draft-cancel', 'x', cancelLabel);
  const replacing = kind === 'substitution';
  let select;
  if (replacing) {
    header.classList.add('draft-replacement-header');
    header.append(element('strong', '', '替换为'));
  } else {
    const name = element('strong', 'comment-author', author);
    name.title = author;
    select = commentTypePicker(reply ? '回复类型' : '评论类型', type, 'draft-type');
    select.name = 'type';
    header.append(commentAvatar(author), name, select);
  }
  header.append(dismiss);
  form.append(header);
  if (replacing) form.append(element('p', 'draft-original', original));
  const row = element('div', 'draft-body');
  const input = element(replacing ? 'input' : 'textarea', 'draft-input');
  if (replacing) input.type = 'text';
  else input.rows = kind === 'edit' ? 2 : 1;
  input.name = 'body';
  input.value = body;
  input.placeholder = field;
  input.required = true;
  input.setAttribute('aria-label', field);
  const send = iconButton('draft-submit', icon, title);
  send.type = 'submit';
  const status = element('p', 'draft-status');
  status.setAttribute('role', 'status');
  row.append(input, send);
  form.append(row, status);
  let state = {};

  const values = () => ({ body: input.value, type: select?.value });
  function refresh() {
    send.disabled = !!state.blocked || !!state.pending || !input.value.trim();
    dismiss.disabled = !!state.pending;
    input.readOnly = !!state.pending;
    if (select) select.disabled = !!state.pending;
    status.textContent = state.message ?? '';
  }
  function setState(next) {
    const wasSubmitting = document.activeElement === send;
    state = next;
    refresh();
    if (wasSubmitting && send.disabled) input.focus({ preventScroll: true });
  }
  dismiss.addEventListener('click', cancel);
  input.addEventListener('input', refresh);
  form.addEventListener('click', event => event.stopPropagation());
  form.addEventListener('submit', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!state.blocked && !state.pending && input.value.trim()) void submit(values());
  });
  form.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!state.pending) cancel();
    }
    if (event.key === 'Enter' && event.ctrlKey && !event.repeat) {
      event.preventDefault();
      if (!state.blocked && !state.pending && input.value.trim()) form.requestSubmit();
    }
  });
  refresh();
  return { form, input, values, setState };
}
