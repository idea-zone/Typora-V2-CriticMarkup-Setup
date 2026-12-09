const storageKey = 'probe-bulk-storage-v1';
const documentRef = 'synthetic:criticmarkup-storage-probe-v1';
const createdAt = '2026-01-01T00:00:00.000Z';

const snapshotCount = 5;

function syntheticSnapshot(index, key) {
  const suffix = index === 0 ? '' : `-${index + 1}`;
  const paragraphs = Array.from({ length: 250 }, (_, index) =>
    `段落 ${index + 1} 中文🌱 ${'a'.repeat(2070)}`);
  const body = paragraphs.join('\r\n\r\n');
  return {
    protocol: 1,
    snapshotId: key + suffix,
    documentRef: documentRef + suffix,
    createdAt,
    original: `{++新++}\r\n\r\n${body}\r\n`,
    intended: `新\r\n\r\n${body}\r\n`,
    status: 'prepared',
    lastErrorCode: null,
  };
}

function matches(actual, expected) {
  return actual != null && Object.keys(expected).every(key =>
    Object.hasOwn(actual, key) && actual[key] === expected[key]);
}

function storageErrorCategory(error) {
  const message = typeof error === 'string' ? error : error?.message ?? '';
  if (error?.name === 'QuotaExceededError' || /quota|storage limit|size limit|too large/iu.test(message)) return 'quota-or-size';
  return 'unknown';
}

export async function checkProbeStorage(storage, action, single = false) {
  const key = single ? 'probe-persist-snapshot-v1' : storageKey;
  const count = single ? 1 : snapshotCount;
  let phase = 'preflight';
  let slot = 0;
  function select(snapshot) {
    slot = snapshot.snapshotId === key ? 1 : Number(snapshot.snapshotId.at(-1));
    return snapshot.snapshotId;
  }
  try {
    const snapshots = Array.from({ length: count }, (_, index) => syntheticSnapshot(index, key));
    const missing = [];
    for (const snapshot of snapshots) {
      phase = 'get';
      select(snapshot);
      const stored = await storage.get(snapshot.snapshotId);
      if (stored == null) missing.push(snapshot);
      else if (!matches(stored, snapshot)) return { code: 'mismatch' };
    }
    if (action === 'clear') {
      if (missing.length === count) return { code: 'absent' };
      for (const snapshot of snapshots) {
        if (!missing.includes(snapshot)) { phase = 'remove'; select(snapshot); await storage.remove(snapshot.snapshotId); }
      }
      for (const { snapshotId } of snapshots) {
        if (await storage.get(snapshotId) != null) return { code: 'remove-unverified' };
      }
      return { code: 'cleared' };
    }
    if (action === 'seed') {
      if (!missing.length) return { code: 'already-seeded' };
      for (const snapshot of missing) { phase = 'set'; select(snapshot); await storage.set(snapshot.snapshotId, snapshot); }
      for (const snapshot of snapshots) {
        if (!matches(await storage.get(snapshot.snapshotId), snapshot)) return { code: 'write-unverified' };
      }
    } else if (missing.length) {
      return { code: 'absent' };
    }
    const encoder = new TextEncoder();
    const bytes = snapshots.reduce((total, snapshot) => total + encoder.encode(JSON.stringify(snapshot)).length, 0);
    return { code: action === 'seed' ? 'seeded' : 'verified', bytes, count };
  } catch (error) {
    return { code: 'unavailable', phase, slot, category: storageErrorCategory(error) };
  }
}
