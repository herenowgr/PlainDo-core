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

test('DURATION counts calendar days first, then elapsed time, for the master and each occurrence', () => {
  for (const [date, duration, firstEnd, nextEnd] of [
    ['2027-03-27', 'PT1H', '03:30', '04:30'],
    ['2027-03-28', 'PT24H', '03:30', '02:30'],
    ['2027-03-27', 'P1W', '02:30', '02:30'],
    ['2027-03-27', 'P1DT1H', '04:30', '03:30'],
    ['2027-10-30', 'PT3H', '05:30', '04:30'],
  ]) {
    const data = event({ ...daily, date, endDate: date, start: '02:30', end: '06:00' }).replace(/DTEND.*/u, 'DURATION:' + duration);
    const [first, next] = occurrences(data);
    assert.deepEqual([first.draft.end, next.series.end, next.draft.end], [firstEnd, firstEnd, nextEnd]);
    const edited = dav.editCalendarEvent(next, 'instance', { ...next.draft, title: 'Renamed' });
    assert.equal(occurrences(edited)[1].draft.end, nextEnd);
    assert.equal(dav.calendarSearchEntries(resource(edited))[1].draft.end, nextEnd);
  }
});

test('UTC aliases without VTIMEZONE keep their instant and reminder independent of the device zone', () => {
  const date = '2027-01-10';
  const base = event({ date, endDate: date, alarm: '10' });
  for (const zone of ['Etc/UTC', 'Coordinated Universal Time']) {
    const data = base.replace(/(DTSTART|DTEND):(\d+T\d+)Z/gu, '$1;TZID=' + zone + ':$2');
    const expected = dav.calendarInstant(date, '09:00', zone, dav.parseCalendar(data)).getTime() - 600000;
    assert.equal(new Date(expected).toISOString(), '2027-01-10T08:50:00.000Z');
    for (const entry of [occurrences(data)[0], dav.calendarSearchEntries(resource(data))[0]]) {
      assert.notEqual(entry.draft.zone, 'floating');
      assert.equal(entry.reminderAt, expected);
      assert.equal(entry.floatingReminder, undefined);
    }
  }
});

test('a nonexistent local start neither fires a reminder nor consumes COUNT', () => {
  const date = '2027-03-27';
  const fields = { zone: 'Europe/Athens', date, endDate: date, start: '03:30', end: '04:30', alarm: '10' };
  assert.throws(() => event({ ...fields, date: '2027-03-28', endDate: '2027-03-28' }), /does not exist/i);
  const series = occurrences(event({ ...fields, repeat: 'FREQ=DAILY;COUNT=3' }));
  assert.deepEqual(series.map(e => [e.draft.date, !!e.reminderAt]),
    [['2027-03-27', true], ['2027-03-29', true], ['2027-03-30', true]]);
});

test('nonexistent RDATE starts produce no event or alarm and no period override', () => {
  const date = '2027-03-26';
  const base = event({ ...daily, date, endDate: date, repeat: 'FREQ=DAILY;COUNT=3', alarm: '10' });
  const extra = (...lines) => base.replace('END:VEVENT', [...lines, 'END:VEVENT'].join('\r\n'));
  const gap = 'RDATE;TZID=Europe/Athens:20270328T033000';
  const period = 'RDATE;VALUE=PERIOD;TZID=Europe/Athens:20270328T023000/PT1H';
  const times = data => occurrences(data).map(e => [e.draft.date, e.draft.start, e.draft.end, e.reminderAt]);
  assert.deepEqual(times(extra(gap)), times(base));
  const data = extra(period, period.replace('023000/PT1H', '033000/PT3H'));
  const rows = occurrences(data);
  assert.equal(rows.length, 4);
  const item = rows.find(row => row.draft.start === '02:30');
  assert.equal(item.draft.end, '04:30');
  const edited = dav.editCalendarEvent(item, 'instance', { ...item.draft, title: 'Renamed' });
  assert.equal(occurrences(edited).find(row => row.title === 'Renamed').draft.end, '04:30');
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
