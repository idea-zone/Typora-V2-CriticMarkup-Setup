export function reviewLocateHandlers(activate) {
  return {
    'data-review-locate': '',
    tabIndex: 0,
    onClick(event) {
      const { target, currentTarget } = event;
      if (event.defaultPrevented || target.closest('button, a, input, textarea, select, summary, label, form, [contenteditable], [data-review-locate]') !== currentTarget) return;
      const selection = currentTarget.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed &&
          (currentTarget.contains(selection.anchorNode) || currentTarget.contains(selection.focusNode))) return;
      event.stopPropagation();
      activate();
    },
    onKeyDown(event) {
      if (event.target !== event.currentTarget || event.repeat || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      event.stopPropagation();
      activate();
    },
  };
}

// Keep adjacent threads under their highlighter even after a reply gives one an ID.
export function commentDisplayGroups(item, { groupAdjacentThreads = false } = {}) {
  const groups = [];
  let previous;
  let previousPlain = false;
  for (const [index, { first, replies }] of item.threads.entries()) {
    const plain = !first.rcId && !first.messageId && !first.replyTo && first.type !== 'REPLY' &&
      first.format !== 'footnote' && !first.metadataInvalid && !replies.length;
    const group = groups.at(-1);
    const adjacent = previous && previous.range.blockId === first.range.blockId &&
      previous.range.end === first.range.start && Boolean(first.reviewWrapped) === Boolean(previous.reviewWrapped);
    const canGroup = groupAdjacentThreads && !item.threadInvalid && first.type !== 'REPLY' &&
      !first.metadataInvalid && !previous?.metadataInvalid;
    if (adjacent && (group.highlight || canGroup || plain && previousPlain)) {
      group.indexes.push(index);
    } else {
      groups.push({ indexes: [index], highlight: index === 0 && item.anchorIsHighlight &&
        item.anchor.range.end === first.range.start });
    }
    previous = replies.at(-1) ?? first;
    previousPlain = plain;
  }
  return groups;
}

export function panelReplyBranches(first, replies) {
  const messages = [first, ...replies];
  const byId = new Map();
  messages.forEach(({ messageId }, index) => {
    if (messageId) byId.set(messageId, byId.has(messageId) ? -1 : index);
  });
  const positions = messages.map(() => ({ depth: 0, children: [] }));
  for (const [replyIndex, reply] of replies.entries()) {
    const index = replyIndex + 1;
    const target = byId.get(reply.replyTo);
    const parent = target >= 0 && target < index ? target : null;
    positions[index].parent = parent;
    if (parent > 0) positions[index].depth = Math.min(3, positions[parent].depth + 1);
    positions[parent ?? 0].children.push(index);
  }
  const ordered = [];
  const pending = [...positions[0].children].reverse();
  while (pending.length) {
    const index = pending.pop();
    const { depth, parent, children } = positions[index];
    ordered.push({ reply: messages[index], replyIndex: index - 1, depth, parent });
    for (let child = children.length - 1; child >= 0; child -= 1) pending.push(children[child]);
  }
  return ordered;
}
