const DEFAULT_DATE_TIME = 'yyyyMMdd HH:mm';
const DEFAULT_TODAY = 'HH:mm';
const tokens = /yyyy|MM|dd|HH|mm|ss/gu;
const storedDate = /^(\d{4})(-?)(\d{2})\2(\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/u;
const unsafeDateSlot = /[|\\{}<>\p{Cc}]/u;
const requiredDateFields = ['yyyy', 'MM', 'dd', 'HH', 'mm'];

function completeDateTimePattern(format) {
  const pattern = typeof format === 'string' ? format.trim() : '';
  if (unsafeDateSlot.test(pattern)) return undefined;
  const fields = [...pattern.matchAll(tokens)].map(([field]) => field);
  if (new Set(fields).size !== fields.length || !requiredDateFields.every(field => fields.includes(field))) return undefined;
  return pattern;
}

function readCustomLocalTime(value, format) {
  const pattern = completeDateTimePattern(format);
  if (!pattern) return undefined;
  const escape = literal => literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  let expression = '^';
  let end = 0;
  for (const { 0: field, index } of pattern.matchAll(tokens)) {
    expression += escape(pattern.slice(end, index)) + `(?<${field}>\\d{${field.length}})`;
    end = index + field.length;
  }
  return new RegExp(expression + escape(pattern.slice(end)) + '$', 'u').exec(value)?.groups;
}

export function commentTimeFormats(settings) {
  const dateTime = typeof settings?.commentDateTimeFormat === 'string' ? settings.commentDateTimeFormat.trim() : '';
  const today = typeof settings?.commentTodayTimeFormat === 'string' ? settings.commentTodayTimeFormat.trim() : '';
  return {
    dateTime: /yyyy|MM|dd/u.test(dateTime) ? dateTime : DEFAULT_DATE_TIME,
    today: /HH|mm|ss/u.test(today) ? today : DEFAULT_TODAY,
  };
}

export function isCommentDateSlot(value) {
  const date = value.trim();
  return storedDate.test(date) || /^\d{4}-\d{2}-\d{2}/u.test(date) ||
    (!unsafeDateSlot.test(date) && /\d{4}/u.test(date) && (date.match(/\d/gu)?.length ?? 0) >= 12);
}

function localTimeFields(date) {
  const pad = value => String(value).padStart(2, '0');
  return {
    yyyy: String(date.getFullYear()).padStart(4, '0'), MM: pad(date.getMonth() + 1), dd: pad(date.getDate()),
    HH: pad(date.getHours()), mm: pad(date.getMinutes()), ss: pad(date.getSeconds()),
  };
}

export function formatInsertedCommentTime(date, dateTimeFormat) {
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid comment time');
  const fields = localTimeFields(date);
  const pattern = completeDateTimePattern(dateTimeFormat) ?? DEFAULT_DATE_TIME;
  return pattern.replace(tokens, token => fields[token]);
}

export function formatCommentTime(value, { dateTime, today }, now = new Date()) {
  const original = value.trim();
  const match = storedDate.exec(original);
  const custom = match ? undefined : readCustomLocalTime(original, dateTime);
  if (!match && !custom) return original;
  const [, year, , month, day, clock, offset = ''] = match ?? [
    '', custom.yyyy, '', custom.MM, custom.dd, `${custom.HH}:${custom.mm}:${custom.ss ?? '00'}`,
  ];
  const calendar = `${year}-${month}-${day}`;
  const midnight = new Date(`${calendar}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== calendar) return original;
  if (!clock) {
    const dateFormat = dateTime.replace(/(?:\s+|T)?(?:HH|mm|ss)(?:[.:/-]?(?:HH|mm|ss))*/gu, '').trim();
    const fields = { yyyy: year, MM: month, dd: day };
    return dateFormat.replace(tokens, token => fields[token]);
  }
  const date = new Date(`${calendar}T${clock}${offset}`);
  if (!Number.isFinite(date.getTime())) return original;
  const fields = localTimeFields(date);
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return (sameDay ? today : dateTime).replace(tokens, token => fields[token]);
}
