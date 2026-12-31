// SPDX-License-Identifier: MIT
// Synthetic CalDAV server: REPORT gives strong ETags, GET a weak one or none (compressing proxy), PUT optionally returns one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { emptyCalendarCache, queueCalendarEvent, flushCalendarChanges, refreshCalendarEventVersion, syncCalendarCache, visibleCalendarEvents, calendarOccurrences, editCalendarEvent, fetchCalendarEvents, calendarVersion, fetchCalendarChanges, matchesOpenXchangeWrite, newCalendarEvent } from '@plaindo/dav-core';
const ics = (s, e) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//QA//EN\r\nBEGIN:VEVENT\r\nUID:qa1\r\nDTSTAMP:20261221T000000Z\r\nDTSTART:${s}\r\nDTEND:${e}\r\nSUMMARY:QA\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
for (const [name, getTag, putTag, reportTag] of [
  ['weak GET, PUT returns strong', (v) => `W/"${v}"`, true, (v) => `"${v}"`],
  ['weak GET, PUT returns none', (v) => `W/"${v}"`, false, (v) => `"${v}"`],
  ['no GET ETag, PUT returns none', () => undefined, false, (v) => `"${v}"`],
  ['weak REPORT, strong GET', (v) => `"${v}"`, true, (v) => `W/"${v}"`],
]) test(name, async () => {
  let v = 1, data = ics('20261222T100000Z', '20261222T110000Z'), log = [];
  const cal = 'https://qa.test/cal/', url = cal + 'qa1.ics', esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const ms = (inner) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">${inner}</d:multistatus>`;
  const transport = async (r) => {
    log.push(r.method + (r.body?.match(/<[dc]:(sync-collection|calendar-multiget|calendar-query|propfind)/)?.[1] ?? ''));
    if (r.method === 'GET') return { status: 200, text: data, etag: getTag('e' + v) };
    if (r.method === 'PUT') { if (r.etag !== `"e${v}"`) return { status: 412 }; v++; data = r.body; return { status: 204, etag: putTag ? `"e${v}"` : undefined }; }
    if (r.method === 'PROPFIND') return { status: 207, text: ms(`<d:response><d:href>/cal/</d:href><d:propstat><d:prop><cs:getctag>c${v}</cs:getctag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`) };
    if (/sync-collection/.test(r.body)) return { status: 501 };
    return { status: 207, text: ms(`<d:response><d:href>/cal/qa1.ics</d:href><d:propstat><d:prop><d:getetag>${reportTag('e' + v)}</d:getetag><c:calendar-data>${esc(data)}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`) };
  };
  let cache = emptyCalendarCache;
  const store = { read: async () => cache, update: async (edit) => (cache = edit(cache)) };
  const account = { calendars: [{ url: cal, name: 'QA', visible: true, access: 'writable', mode: 'read-write' }] };
  const sync = () => syncCalendarCache(store, account, transport, fetchCalendarEvents, calendarVersion, undefined, undefined, undefined, undefined, undefined, fetchCalendarChanges);
  assert.deepEqual(await sync(), []);
  const occ = () => calendarOccurrences(visibleCalendarEvents(cache)[0], '2026-12-21', '2026-12-31')[0];
  const move = async (h) => { const o = occ(); await queueCalendarEvent(store, account, { source: o.source, data: editCalendarEvent(o, 'series', { ...o.draft, start: `${h}:00`, end: `${h + 1}:00` }) }); };
  if (reportTag('x').startsWith('W/')) {
    assert.equal(occ().editRestriction, 'version');
    await refreshCalendarEventVersion(store, account, transport, occ().source);
  }
  assert.equal(occ().editRestriction, undefined, 'before any move');
  await move(12);
  await flushCalendarChanges(store, account, transport);
  assert.equal(cache.changes.length, 0, 'saved');
  assert.equal(occ().editRestriction, undefined, 'straight after the move');
  await move(14); await sync();
  assert.equal(occ().editRestriction, undefined, 'after the next sync');
  assert.equal(v, 3);
});

const resource = (lines) => ({ calendar: 'https://qa.test/cal/', url: 'https://qa.test/cal/a.ics', etag: '"1"', data: ['BEGIN:VCALENDAR', 'VERSION:2.0',
  'PRODID:-//QA//EN', 'BEGIN:VEVENT', 'UID:a', 'DTSTAMP:20261221T000000Z', ...lines, 'SUMMARY:QA', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n') });
for (const [name, lines] of [
  ['no DTEND', ['DTSTART:20261222T090000Z']], ['DTEND equal to DTSTART', ['DTSTART:20261222T090000Z', 'DTEND:20261222T090000Z']],
  ['zero DURATION', ['DTSTART:20261222T090000Z', 'DURATION:PT0S']],
]) test(`an imported event with no length can move: ${name}`, () => {
  const [event] = calendarOccurrences(resource(lines), '2026-12-21', '2026-12-28');
  const draft = { ...event.draft, date: '2026-12-23', endDate: '2026-12-23', start: '11:30', end: '11:30' };
  const moved = editCalendarEvent(event, 'series', draft);
  assert.match(moved, /DTSTART:20261223T113000Z/u);
  assert.doesNotMatch(moved, /DTEND|DURATION/u);
  assert.throws(() => editCalendarEvent(event, 'series', { ...draft, end: '11:00' }), /end must not be before/u);
});

test('an event can start and end at the same time', () => {
  const [event] = calendarOccurrences(resource(['DTSTART:20261222T090000Z', 'DTEND:20261222T093000Z']), '2026-12-21', '2026-12-28');
  const shortened = editCalendarEvent(event, 'series', { ...event.draft, end: event.draft.start });
  assert.doesNotMatch(shortened, /DTEND|DURATION/u);
  const [saved] = calendarOccurrences({ ...resource([]), data: shortened }, '2026-12-21', '2026-12-28');
  assert.deepEqual([saved.date, saved.time, saved.endDate, saved.endTime], [event.date, event.time, event.date, event.time]);
  const lengthened = editCalendarEvent(saved, 'series', { ...saved.draft, end: event.draft.end });
  assert.match(lengthened, /DTEND:20261222T093000Z/u);
  const created = newCalendarEvent({ ...event.draft, end: event.draft.start }, 'no-length');
  assert.doesNotMatch(created, /DTEND|DURATION/u);
  assert.ok(matchesOpenXchangeWrite(created.replace('-//PlainDo//Calendar//EN', '-//Open-Xchange//QA//EN').replace(/DTSTART(\S*)/u, '$&\r\nDTEND$1'), created));
  assert.throws(() => newCalendarEvent({ ...event.draft, end: '08:59' }, 'reversed'), /end must not be before/u);
});

test('an open event can be saved after only its version tag changed, but not after its contents changed', async () => {
  const source = resource(['DTSTART:20261222T090000Z', 'DTEND:20261222T093000Z']);
  const account = { calendars: [{ url: source.calendar, name: 'QA', visible: true, access: 'writable', mode: 'read-write' }] };
  const edited = source.data.replace('SUMMARY:QA', 'SUMMARY:Edited');
  for (const [current, etag] of [[{ ...source, etag: '"2"' }, '"2"'], [{ ...source, etag: undefined }, '"1"']]) {
    let cache = { ...emptyCalendarCache, resources: [current] };
    await queueCalendarEvent({ read: async () => cache, update: async (edit) => (cache = edit(cache)) }, account, { source, data: edited });
    assert.equal(cache.changes[0].base.etag, etag);
  }
  const changed = { ...emptyCalendarCache, resources: [{ ...source, etag: '"2"', data: source.data.replace('SUMMARY:QA', 'SUMMARY:Other') }] };
  await assert.rejects(queueCalendarEvent({ read: async () => changed, update: async (edit) => edit(changed) }, account, { source, data: edited }), /This event changed/u);
});

test('editing one end time preserves exact provider times and the other recurrence instances', () => {
  const source = resource([
    'DTSTART;X-PLAINDO-INSTANT="2026-12-22T09:00:18.000Z":20261222T090017Z',
    'DTEND:20261222T093041Z',
    'RRULE:FREQ=DAILY;COUNT=3',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'TRIGGER:-PT5M', 'END:VALARM',
  ]);
  const occurrences = (event) => calendarOccurrences(event, '2026-12-21', '2026-12-25');
  const [, second] = occurrences(source);
  const edited = editCalendarEvent(second, 'instance', { ...second.draft, end: '10:15' });
  const unfolded = edited.replace(/\r\n[ \t]/gu, '');
  assert.deepEqual(unfolded.split('\r\n').filter((line) => /^(DTSTART|DTEND|RECURRENCE-ID)[;:]/u.test(line))
    .map((line) => line.replace(/;.*(?=:\d{8}T)/u, '')), [
    'DTSTART:20261222T090017Z', 'DTEND:20261222T093041Z',
    'DTSTART:20261223T090017Z', 'DTEND:20261223T101500Z', 'RECURRENCE-ID:20261223T090017Z',
  ]);
  assert.match(unfolded, /DTSTART;X-PLAINDO-INSTANT="2026-12-22T09:00:18.000Z":20261222T090017Z/u);
  const saved = occurrences({ ...source, data: edited });
  assert.equal(saved.find(({ draft }) => draft.date === '2026-12-22').reminderAt, Date.parse('2026-12-22T08:55:18Z'));
  assert.deepEqual(saved.map(({ draft }) => [draft.date, draft.start, draft.end]).sort(), [
    ['2026-12-22', '09:00', '09:30'],
    ['2026-12-23', '09:00', '10:15'],
    ['2026-12-24', '09:00', '09:30'],
  ]);
});
