// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import * as dav from '@plaindo/dav-core';

const day = '2026-12-31';
const calendar = 'https://qa.test/cal/';
const url = calendar + 'demo.ics';
const resource = (data, etag = '"1"') => ({ calendar, url, data, etag });
const event = (fields = {}) => dav.newCalendarEvent({
  ...dav.emptyEventDraft(day, calendar), title: 'Base', zone: 'UTC', ...fields,
}, 'demo');
const occurrences = data => dav.calendarOccurrences(resource(data), '2026-12-01', '2027-12-01');

const daily = { zone: 'Europe/Athens', repeat: 'FREQ=DAILY;COUNT=4' };
test('DTEND duration survives a title-only exception at both clock changes', () => {
  const lengths = ['2027-03-27', '2027-10-30'].map(date => {
    const data = event({ ...daily, date, endDate: date, start: '02:30', end: '04:30' });
    const instance = occurrences(data)[1];
    assert.equal(instance.draft.end, date === '2027-03-27' ? '05:30' : '03:30');
    const edited = dav.editCalendarEvent(instance, 'instance', { ...instance.draft, title: 'Other title' });
    const root = dav.parseCalendar(edited);
    const exception = root.getAllSubcomponents('vevent').find(e => e.hasProperty('recurrence-id'));
    const instant = name => exception.getFirstPropertyValue(name).toJSDate();
    return (instant('dtend') - instant('dtstart')) / 60000;
  });
  assert.deepEqual(lengths, [120, 120]);
});

test('a nominal one-day DURATION keeps the local time at a clock change', () => {
  const date = '2027-03-26';
  const data = event({ ...daily, date, endDate: date }).replace(/DTEND.*/u, 'DURATION:P1D');
  const instance = occurrences(data)[1];
  assert.deepEqual([instance.draft.endDate, instance.draft.end], ['2027-03-28', '09:00']);
  const edited = dav.editCalendarEvent(instance, 'instance', { ...instance.draft, title: 'Renamed' });
  assert.equal(occurrences(edited)[1].draft.end, '09:00');
  assert.equal(edited.match(/DURATION:P1D/gu).length, 2);
});

test('a nonexistent local start neither fires a reminder nor consumes COUNT', () => {
  const date = '2027-03-27';
  const fields = { zone: 'Europe/Athens', date, endDate: date, start: '03:30', end: '04:30', alarm: '10' };
  assert.throws(() => event({ ...fields, date: '2027-03-28', endDate: '2027-03-28' }), /does not exist/i);
  const series = occurrences(event({ ...fields, repeat: 'FREQ=DAILY;COUNT=3' }));
  assert.deepEqual(series.map(e => [e.draft.date, !!e.reminderAt]),
    [['2027-03-27', true], ['2027-03-29', true], ['2027-03-30', true]]);
});

const withDates = (...lines) => event().replace('END:VEVENT', [...lines, 'END:VEVENT'].join('\r\n'));
test('recurrence sets without RRULE include DTSTART and respect EXDATE', () => {
  const extra = 'RDATE:20270102T090000Z', exclude = 'EXDATE:20261231T090000Z';
  const dates = rows => occurrences(withDates(...rows)).map(e => e.draft.date);
  assert.deepEqual([[extra], [exclude], [extra, exclude], ['RDATE:20261231T090000Z,20270102T090000Z']].map(dates),
    [[day, '2027-01-02'], [], ['2027-01-02'], [day, '2027-01-02']]);
});

test('RDATE PERIOD retains the regular instances and its own end time', async () => {
  const results = [];
  for (const end of ['20270102T110000Z', 'PT2H']) {
    const data = withDates('RRULE:FREQ=DAILY;COUNT=2', 'RDATE;VALUE=PERIOD:20270102T090000Z/' + end);
    const feed = await dav.collectCalendarFeed([resource(data)], '2026-12-30', '2027-01-04', new AbortController().signal);
    results.push([feed.invalid, ...feed.events.map(e => e.draft.end)]);
    const extra = feed.events.at(-1);
    const edited = dav.editCalendarEvent(extra, 'instance', { ...extra.draft, title: 'Late' });
    assert.equal(occurrences(edited).at(-1).draft.end, '11:00');
    assert.equal(occurrences(dav.editCalendarEvent(extra, 'instance', null)).length, 2);
  }
  assert.deepEqual(results, Array(2).fill([false, '10:00', '10:00', '11:00']));
});

test('00:00:45 overlaps the next day, exact midnight does not', () => {
  const counts = ['00:00:00', '00:00:45', '00:01:00'].map(end => {
    const data = event({ zone: 'floating', start: '23:55:30', endDate: '2027-01-01', end });
    return dav.calendarOccurrences(resource(data), '2027-01-01', '2027-01-02').length;
  });
  assert.deepEqual(counts, [0, 1, 1]);
});

test('an EXDATE counts against the rule and a period overrides an existing start once', () => {
  const data = withDates('RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20270101T090000Z',
    'RDATE;VALUE=PERIOD:20270102T090000Z/PT3H');
  assert.deepEqual(occurrences(data).map(e => [e.draft.date, e.draft.end]), [[day, '10:00'], ['2027-01-02', '12:00']]);
});
