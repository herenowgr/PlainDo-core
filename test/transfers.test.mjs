// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyCollection, parseRecord, saveRecord } from '@plaindo/gtdtxt-core';
import { newCalendarEvent } from '@plaindo/dav-core/calendar';
import { calendarFieldLoss, eventDraftForRecord, listDraftForEvent, removeVerifiedCalendarSource, transferableRecord } from '@plaindo/gtdtxt-dav';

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
