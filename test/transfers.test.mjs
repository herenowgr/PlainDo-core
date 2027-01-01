// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyCollection, parseRecord, saveRecord } from '@plaindo/gtdtxt-core';
import { calendarOccurrences, calendarSearchEntries, editCalendarEvent, isTransferableCalendarEvent, newCalendarEvent } from '@plaindo/dav-core/calendar';
import { calendarFieldLoss, confirmCalendarDestination, eventDraftForRecord, listDraftForEvent, removeVerifiedCalendarSource, transferableRecord, transferListDestinations } from '@plaindo/gtdtxt-dav';

test('a saved GTD.txt record can produce a calendar event through the public packages', () => {
  const raw = 'Walk the dog id:t7 due:2026-03-30';
  const collection = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
  const item = transferableRecord(collection, { file: 'todo.txt', raw });
  const draft = eventDraftForRecord(item, '2026-03-31', 'https://calendar.example.test/dav/');
  const event = newCalendarEvent(draft, 'walk');
  assert.equal(draft.date, '2026-03-30');
  assert.equal(draft.title, 'Walk the dog');
  assert.match(event, /SUMMARY:Walk the dog/u);
  assert.equal(parseRecord(collection['todo.txt']).description, draft.title);
});

test('moving an external path to a calendar is blocked even when dropping task fields', () => {
  const raw = 'Review notes path:D:/My%20Notes path:unavailable';
  const collection = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
  const source = { file: 'todo.txt', raw };
  assert.deepEqual(calendarFieldLoss({ record: parseRecord(raw) }), [
    'External location · D:/My%20Notes',
    'External location · unavailable',
  ]);
  for (const omitTaskFields of [false, true]) {
    assert.throws(() => transferableRecord(collection, source, omitTaskFields), /cannot keep external file or folder links/u);
    assert.equal(collection['todo.txt'], raw);
  }
});

test('a transferred schedule uses the start zone for both endpoints and the correct last date', () => {
  const calendar = 'https://calendar.example.test/dav/';
  for (const [end, expected, seconds = '00'] of [
    ['DTEND:20270103T080050Z', '2027-01-03 10h00m10–10h00m50', '10'],
    ['DURATION:PT40S', '2027-01-03 10h00m10–10h00m50', '10'],
    ['DTEND:20270103T110000Z', '2027-01-03 10h00–13h00'],
    ['DTEND:20270103T223000Z', '2027-01-03 through 2027-01-04 10h00–00h30'],
    ['DTEND;TZID=America/New_York:20270103T110000', '2027-01-03 10h00–18h00'],
    ['DTEND;TZID=Europe/Athens:20270103T110000', '2027-01-03 10h00–11h00'],
  ]) {
    const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:trip', 'SUMMARY:Trip',
      'DTSTART;TZID=Europe/Athens:20270103T1000' + seconds, end, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    const [event] = calendarSearchEntries({ calendar, url: calendar + 'trip.ics', data, etag: '"1"' });
    assert.ok(isTransferableCalendarEvent(event));
    const raw = listDraftForEvent(event) + ' id:t1';
    const saved = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
    assert.equal(parseRecord(saved['todo.txt']).description, 'Trip · ' + expected + ' (Europe/Athens)');
    assert.equal(listDraftForEvent(event, { includeSchedule: false }), 'Trip');
    assert.ok(editCalendarEvent(event, 'series', { ...event.series, title: 'Flight' }).includes(end));
  }
});

test('a calendar resource with a task or journal cannot be transferred as a single event', () => {
  const calendar = 'https://calendar.example.test/dav/';
  const draft = eventDraftForRecord({ record: parseRecord('Trip') }, '2027-01-03', calendar);
  const original = newCalendarEvent(draft, 'trip');
  for (const component of ['VTODO', 'VJOURNAL']) {
    const data = original.replace('END:VCALENDAR', ['BEGIN:' + component, 'UID:other', 'END:' + component, 'END:VCALENDAR'].join('\r\n'));
    const [item] = calendarSearchEntries({ calendar, url: calendar + 'trip.ics', data, etag: '"1"' });
    assert.equal(isTransferableCalendarEvent(item), false);
  }
});

test('a transferred timed DURATION preserves elapsed hours across both changes of clock', () => {
  const calendar = 'https://calendar.example.test/dav/';
  for (const [day, duration, end] of [
    ['20270328', 'PT1H', '04h30'], ['20270328', 'PT60M', '04h30'], ['20270328', 'PT3600S', '04h30'],
    ['20271031', 'PT3H', '04h30'],
  ]) {
    const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:trip', 'SUMMARY:Trip',
      'DTSTART;TZID=Europe/Athens:' + day + 'T023000', 'DURATION:' + duration, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    const source = { calendar, url: calendar + 'trip.ics', data, etag: '"1"' };
    const [item] = calendarSearchEntries(source);
    assert.ok(isTransferableCalendarEvent(item));
    const raw = listDraftForEvent(item);
    assert.equal(listDraftForEvent(calendarOccurrences(source, '2027-03-01', '2027-11-02')[0]), raw);
    const saved = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
    assert.equal(saved['todo.txt'], 'Trip · ' + item.draft.date + ' 02h30–' + end + ' (Europe/Athens)');
    assert.doesNotThrow(() => newCalendarEvent(item.draft, 'copy'));
  }
});

test('phone numbers and h: stay description text in every available destination', () => {
  const draft = { location: '', notes: '', url: '', start: '10:00', end: '11:00' };
  const title = 'Call +30210 about h:2';
  const raw = listDraftForEvent({ title, draft }, { includeSchedule: false });
  for (const destination of transferListDestinations) {
    const saved = saveRecord(emptyCollection(), { destination, raw });
    assert.equal(parseRecord(saved[destination], destination).description, title);
  }
});

test('the preview keeps estimate units and displays names with spaces', () => {
  for (const [file, raw, expected] of [
    ['todo.txt', 'Call est:2h', 'Estimate · 2h'],
    ['todo.txt', 'Call est:30m', 'Estimate · 30m'],
    ['waitingfor.txt', 'Call who:Mary_Smith', 'Waiting for · Mary Smith'],
  ]) {
    const lists = saveRecord(emptyCollection(), { destination: file, raw });
    assert.deepEqual(calendarFieldLoss(transferableRecord(lists, { file, raw }, true)), [expected]);
    assert.equal(lists[file], raw);
  }
});

test('event text cannot become a completion mark, priority, creation date or attachment of the new record', () => {
  const draft = { location: '', notes: '', url: '', start: '10:00', end: '11:00' };
  for (const [title, raw] of [
    ['x Files marathon', 'Event: x Files marathon'], ['(A) team meeting', 'Event: (A) team meeting'], ['2026-12-20 recap', 'Event: 2026-12-20 recap'],
    ['Extra (A) x', 'Extra (A) x'], ['Call +Ann re: @home id:7', 'Call + Ann re: @ home id: 7'],
    ['Read path:file:///notes', 'Read path: file: ///notes'], ['Join https://meet.example.test:8443/a', 'Join https://meet.example.test:8443/a'],
  ]) {
    assert.equal(listDraftForEvent({ title, draft }, { includeSchedule: false }), raw);
    const record = parseRecord(raw);
    assert.equal(record.status, 'open');
    assert.equal(record.priority, undefined);
    assert.equal(record.description, raw);
    assert.equal(record.metadata.length, 0);
  }
});

test('the moved event is removed under its current version and kept when its contents changed', async () => {
  const calendar = 'https://calendar.example.test/dav/';
  const data = newCalendarEvent({ ...eventDraftForRecord({ record: parseRecord('Walk the dog') }, '2026-03-31', calendar) }, 'walk');
  const event = { calendar, url: `${calendar}walk.ics`, data };
  const requests = [];
  const transport = async (request) => { requests.push(request); return { status: request.method === 'DELETE' ? 204 : 404 }; };
  await removeVerifiedCalendarSource(transport, event, '"1"', { ...event, etag: '"2"' });
  assert.equal(requests.find(({ method }) => method === 'DELETE').etag, '"2"');
  requests.length = 0;
  for (const [tag, current] of [
    ['"1"', { ...event, etag: '"2"', data: data.replace('Walk', 'Wash') }], ['"1"', event], ['', { ...event, etag: '"1"' }],
  ]) await assert.rejects(removeVerifiedCalendarSource(transport, event, tag, current), /changed/u);
  assert.equal(requests.length, 0);
});

test('the calendar transfer keeps its source unless the destination confirms the intended event', async () => {
  const calendar = 'https://calendar.example.test/dav/';
  const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
    'UID:walk', 'DTSTAMP:20260329T120000Z', 'DTSTART:20260330T120000Z', 'SUMMARY:Walk the dog',
    'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const destination = { calendar, url: calendar + 'walk.ics', data };
  const source = { calendar: calendar + 'source/', url: calendar + 'source/walk.ics', data, etag: '"source"' };
  const requests = [];
  let original = source;
  let receipt;
  const transport = async (request) => {
    requests.push(request);
    if (request.method === 'PUT') return { status: 201 };
    if (request.method === 'DELETE') {
      original = null;
      return { status: 204 };
    }
    const saved = request.url === destination.url ? receipt : original;
    return saved ? { status: 200, text: saved.data, etag: saved.etag } : { status: 404 };
  };
  const move = async () => {
    await confirmCalendarDestination(transport, destination, 'walk', null);
    await removeVerifiedCalendarSource(transport, source, '"source"', original);
  };

  for (receipt of [null, { data: data.replace('Walk the dog', 'Wash the dog'), etag: '"other"' }]) {
    requests.length = 0;
    await assert.rejects(move(), /destination calendar did not confirm/u);
    assert.deepEqual(requests.map(({ method, url }) => [method, url]),
      [['PUT', destination.url], ['GET', destination.url]]);
    assert.equal(original, source);
  }
  requests.length = 0;
  receipt = { data, etag: '"destination"' };
  await move();
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
    ['PUT', destination.url], ['GET', destination.url], ['DELETE', source.url], ['GET', source.url],
  ]);
  assert.equal(requests[2].etag, '"source"');
  assert.equal(original, null);
});

test('splitting calendar text into words never creates a new tag or field', () => {
  const url = 'https://meet.example.test:8443/path?q=re:+acme';
  const calendar = 'https://calendar.example.test/dav/';
  const text = 'Meeting re:+acme with:@Ann after:09:00 +@Ann ++project @after:id:t7 see:' + url;
  for (const field of ['title', 'notes', 'location']) {
    const data = newCalendarEvent({ title: 'Meeting', calendar, start: '10:00', end: '11:00', zone: 'UTC',
      date: '2027-01-03', endDate: '2027-01-03', location: '', notes: '', url: '', [field]: text }, 'meeting');
    const [event] = calendarSearchEntries({ calendar, url: calendar + 'meeting.ics', data, etag: '"1"' });
    for (const includeSchedule of [false, true]) {
      const raw = listDraftForEvent(event, { includeSchedule });
      const saved = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
      const record = parseRecord(saved['todo.txt']);
      assert.equal(record.description, raw);
      assert.deepEqual([record.projects, record.contexts, record.metadata], [[], [], []]);
      assert.ok(raw.replaceAll(' ', '').includes(text.replaceAll(' ', '')));
      assert.ok(raw.includes(url));
      assert.equal(raw.includes('10h00–11h00'), includeSchedule);
    }
  }
});

test('a bare after: in an event title stays readable when saved as an action', () => {
  const draft = { location: '', notes: '', url: '', start: '10:00', end: '11:00' };
  const raw = listDraftForEvent({ title: 'Review after:', draft }, { includeSchedule: false });
  const saved = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
  const record = parseRecord(saved['todo.txt']);
  assert.equal(record.description, 'Review after :');
  assert.deepEqual(record.metadata, []);
});

test('the preview names the original creation date even for an invalid day', () => {
  for (const date of ['2026-01-02', '2026-02-31']) {
    const raw = date + ' Trip';
    const item = transferableRecord({ ...emptyCollection(), 'todo.txt': raw }, { file: 'todo.txt', raw }, true);
    assert.deepEqual(calendarFieldLoss(item), ['Creation date · ' + date]);
  }
});
