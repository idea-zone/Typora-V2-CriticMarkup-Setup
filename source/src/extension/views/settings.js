// Normalize and validate snapshots of the settings managed by Typora.

export const DEFAULT_SETTINGS = {
  commentAuthor: '审阅人',
  commentType: 'NOTE',
  commentTime: true,
  autoOpenPanel: false,
  experimentalWriteEnabled: false,
  resolutionMode: 'modify',
};

const SELECTABLE_TYPES = ['ASK', 'EDIT', 'PRAISE', 'NOTE'];

export function normalizeType(value) {
  const type = String(value ?? '').trim().toUpperCase();
  if (SELECTABLE_TYPES.includes(type)) return { type, ok: true };
  // Accept a safe custom tag but never an empty/ambiguous one.
  if (type && !/[|\\{}\r\n:]/u.test(type)) return { type, ok: true };
  return { type: DEFAULT_SETTINGS.commentType, ok: false };
}

export function normalizeAuthor(value) {
  const author = String(value ?? '').trim();
  if (!author) return { author: DEFAULT_SETTINGS.commentAuthor, ok: false, reason: 'empty-author' };
  if (/[|\\{}\r\n]/u.test(author)) return { author: DEFAULT_SETTINGS.commentAuthor, ok: false, reason: 'metadata-syntax' };
  return { author, ok: true };
}

/**
 * Accept either a getter function `get(key)` or a plain object
 * `read(key)`. Returns a frozen normalized snapshot plus diagnostics.
 */
export function loadSettings(read) {
  const get = typeof read === 'function' ? read : (key) => read?.[key];
  const diagnostics = [];
  const rawAuthor = get('commentAuthor');
  const author = rawAuthor === undefined ? { author: DEFAULT_SETTINGS.commentAuthor, ok: true } : normalizeAuthor(rawAuthor);
  if (!author.ok) diagnostics.push({ key: 'commentAuthor', reason: author.reason });
  const rawType = get('commentType');
  const type = rawType === undefined ? { type: DEFAULT_SETTINGS.commentType, ok: true } : normalizeType(rawType);
  if (!type.ok) diagnostics.push({ key: 'commentType', reason: 'invalid-type' });
  const time = get('commentTime');
  const commentTime = typeof time === 'boolean' ? time : DEFAULT_SETTINGS.commentTime;
  if (time !== undefined && typeof time !== 'boolean') diagnostics.push({ key: 'commentTime', reason: 'invalid-boolean' });
  const autoOpen = get('autoOpenPanel');
  const autoOpenPanel = typeof autoOpen === 'boolean' ? autoOpen : DEFAULT_SETTINGS.autoOpenPanel;
  const experimentalWrite = get('experimentalWriteEnabled');
  const experimentalWriteEnabled = typeof experimentalWrite === 'boolean'
    ? experimentalWrite : DEFAULT_SETTINGS.experimentalWriteEnabled;
  if (experimentalWrite !== undefined && typeof experimentalWrite !== 'boolean') {
    diagnostics.push({ key: 'experimentalWriteEnabled', reason: 'invalid-boolean' });
  }
  return Object.freeze({
    commentAuthor: author.author,
    commentType: type.type,
    commentTime,
    commentDateTimeFormat: get('commentDateTimeFormat'),
    autoOpenPanel,
    experimentalWriteEnabled,
    resolutionMode: get('resolutionMode') === 'mark' ? 'mark' : DEFAULT_SETTINGS.resolutionMode,
    diagnostics: Object.freeze(diagnostics),
  });
}

/** Settings used when a write constructs comment markup. */
export function writeSettings(snapshot) {
  return {
    commentAuthor: snapshot.commentAuthor,
    commentType: snapshot.commentType,
    commentTime: snapshot.commentTime,
    commentDateTimeFormat: snapshot.commentDateTimeFormat,
  };
}
