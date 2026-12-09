import assert from 'node:assert/strict';
import test from 'node:test';
import { commentTimeFormats, formatCommentTime, formatInsertedCommentTime } from '../src/extension/views/comment-time.js';

test('comment timestamps show only local time today and use a full date on other days', () => {
  const defaults = commentTimeFormats();
  const now = new Date(2026, 11, 6, 1, 10);
  const today = new Date(2026, 11, 6, 0, 5).toISOString();
  const yesterday = new Date(2026, 11, 5, 23, 55).toISOString();
  assert.equal(formatCommentTime(today, defaults, now), '00:05');
  assert.equal(formatCommentTime(yesterday, defaults, now), '20261205 23:55');
  assert.equal(formatCommentTime('2026-12-07T09:30:00', defaults, now), '20261207 09:30');
});

test('custom timestamp patterns preserve legacy dates without inventing a clock time', () => {
  const formats = commentTimeFormats({ commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss', commentTodayTimeFormat: 'HH:mm:ss' });
  const now = new Date(2026, 11, 6, 12);
  assert.equal(formatCommentTime('2026-12-06 09:30:04', formats, now), '09:30:04');
  assert.equal(formatCommentTime('20261205 08:09', formats, now), '05/12/2026 08:09:00');
  assert.equal(formatCommentTime(' 2026-12-06 ', formats, now), '06/12/2026');
  assert.equal(formatCommentTime('2026-02-30', formats, now), '2026-02-30');
  assert.equal(formatCommentTime('旧版自由格式', formats, now), '旧版自由格式');
  assert.deepEqual(commentTimeFormats({ commentDateTimeFormat: '', commentTodayTimeFormat: 'invalid' }), commentTimeFormats());
});

test('insertion uses the complete configured format and can display the resulting time as today', () => {
  const date = new Date(2026, 11, 6, 1, 10, 23);
  const { dateTime, today } = commentTimeFormats({ commentDateTimeFormat: 'dd/MM/yyyy HH:mm:ss', commentTodayTimeFormat: 'HH:mm' });
  const stored = formatInsertedCommentTime(date, dateTime);
  assert.equal(stored, '06/12/2026 01:10:23');
  assert.equal(formatCommentTime(stored, { dateTime, today }, date), '01:10');
  assert.equal(formatCommentTime(stored, { dateTime, today }, new Date(2026, 11, 7)), stored);
  assert.equal(formatInsertedCommentTime(date, 'HH:mm'), '20261206 01:10');
  assert.equal(formatInsertedCommentTime(date, 'yyyy|MM|dd HH:mm'), '20261206 01:10');
});
