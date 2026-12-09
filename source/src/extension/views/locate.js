const unavailable = reason => ({ kind: 'unavailable', reason });

export function resolveAnchor(anchor, latestSnapshot, verifiedMapping) {
  if (!latestSnapshot || anchor.documentSession !== latestSnapshot.documentSession ||
      anchor.revision !== latestSnapshot.revision) return unavailable('stale');

  const { blockId, start, end } = anchor.range;
  const matches = latestSnapshot.blocks.filter(block => block.blockId === blockId);
  if (matches.length !== 1) return unavailable('ambiguous-block');
  const [block] = matches;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start ||
      end > block.source.length || block.source.slice(start, end) !== anchor.expectedText) {
    return unavailable('source-mismatch');
  }

  const target = verifiedMapping?.mapRange?.(block, anchor.range);
  if (target?.blockId == null) return unavailable('unverified');
  const { blockId: targetId, from, to } = target;
  if (from === undefined && to === undefined) return { kind: 'block', blockId: targetId };
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from) {
    return unavailable('unverified');
  }
  return { kind: 'exact', blockId: targetId, from, to };
}
