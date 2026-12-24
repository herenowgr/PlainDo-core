// SPDX-License-Identifier: MIT
// Two devices change one calendar object. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarOccurrences, calendarSearchEntries, editCalendarEvent, emptyCalendarCache, emptyEventDraft, flushCalendarChanges,
  newCalendarEvent, queueCalendarEvent, syncCalendarMove } from '@plaindo/dav-core';
import { removeVerifiedCalendarSource } from '@plaindo/gtdtxt-dav';
import { mergeCalendarData } from '../packages/dav-core/dist/eventMerge.js';

const day = '2026-12-21', calendar = 'https://qa.test/cal/', url = calendar + 'e1.ics';
const create = (fields = {}) => newCalendarEvent({ ...emptyEventDraft(day, calendar), title: 'Base', zone: 'UTC', ...fields }, 'e1');
const daily = () => create({ repeat: 'FREQ=DAILY;COUNT=5' });
const source = (data) => ({ calendar, url, data, etag: '"1"' });
const series = (data, change) => { const entry = { ...calendarSearchEntries(source(data))[0], writable: true }; return editCalendarEvent(entry, 'series', { ...entry.series, ...change }); };
const instance = (data, index, change) => { const entry = { ...calendarOccurrences(source(data), day, '2026-12-28')[index], writable: true };
  return editCalendarEvent(entry, 'instance', change && { ...entry.draft, ...change }); };
const titles = (data) => calendarOccurrences(source(data), day, '2026-12-28').map(({ title }) => title);

test('different fields merge, in either order', () => {
  const base = create(), a = series(base, { title: 'A' }), b = series(base, { location: 'Room', start: '11:00', end: '12:00' });
  for (const merged of [mergeCalendarData(base, a, b), mergeCalendarData(base, b, a)]) {
    const [{ title, draft }] = calendarOccurrences(source(merged), day, '2026-12-28');
    assert.deepEqual([title, draft.location, draft.start], ['A', 'Room', '11:00']);
  }
});
test('the same field, changed differently, needs a decision; changed equally, it does not', () => {
  const base = create();
  assert.equal(mergeCalendarData(base, series(base, { title: 'A' }), series(base, { title: 'B' })), undefined);
  assert.equal(mergeCalendarData(base, series(base, { start: '08:00' }), series(base, { end: '18:00' })), undefined);
  assert.deepEqual(titles(mergeCalendarData(base, series(base, { title: 'A' }), series(base, { title: 'A', location: 'Room' }))), ['A']);
});
test('different occurrences merge: edits, and occurrences left out', () => {
  const base = daily();
  assert.deepEqual(titles(mergeCalendarData(base, instance(base, 1, { title: 'A' }), instance(base, 3, { title: 'B' }))), ['Base', 'A', 'Base', 'B', 'Base']);
  assert.deepEqual(titles(mergeCalendarData(base, instance(base, 1, null), instance(base, 3, null))), ['Base', 'Base', 'Base']);
  assert.deepEqual(titles(mergeCalendarData(base, instance(base, 1, null), instance(base, 3, { title: 'B' }))), ['Base', 'Base', 'B', 'Base']);
});
test('an occurrence edited on one device and left out on the other, or a new schedule under it, needs a decision', () => {
  const base = daily(), edited = instance(base, 1, { title: 'A' });
  for (const other of [instance(base, 1, null), series(base, { start: '15:00', end: '16:00' }), series(base, { repeat: 'FREQ=WEEKLY;COUNT=5' })]) {
    assert.equal(mergeCalendarData(base, edited, other), undefined); assert.equal(mergeCalendarData(base, other, edited), undefined);
  }
});
test('unreadable or repeated components are never merged', () => {
  const base = create(), twice = base.replace(/(BEGIN:VEVENT[\s\S]*END:VEVENT\r?\n)/u, '$1$1');
  assert.equal(mergeCalendarData(base, 'no calendar', series(base, { title: 'B' })), undefined);
  assert.equal(mergeCalendarData(base, twice, series(base, { title: 'B' })), undefined);
});

function setup(data) {
  let version = 1; const server = { data, puts: 0, before: undefined };
  const transport = async (request) => {
    if (request.method === 'GET') return server.data === null ? { status: 404 } : { status: 200, text: server.data, etag: `"${version}"` };
    server.before?.(request);
    if (server.data === null) return { status: 404 };
    if (request.etag !== `"${version}"`) return { status: 412 };
    server.puts++; server.data = request.method === 'DELETE' ? null : request.body; version++; return { status: 204 };
  };
  server.write = (next) => { server.data = next; version++; };
  let cache = { ...emptyCalendarCache, calendars: [calendar], resources: [source(data)] };
  const store = { read: async () => cache, update: async (edit) => (cache = edit(cache)) };
  const account = { endpoint: calendar, username: 'qa', calendars: [{ url: calendar, name: 'QA', visible: true, access: 'writable' }] };
  return { server, transport, store, account, cache: () => cache, flush: (policy) => flushCalendarChanges(store, account, transport, () => true, policy) };
}
test('a queued edit is carried over to the newer version, before the write and after a 412', async () => {
  for (const race of [false, true]) {
    const base = create(), f = setup(base);
    await queueCalendarEvent(f.store, f.account, { source: source(base), data: series(base, { title: 'A' }) });
    const other = series(base, { location: 'Room' });
    if (race) f.server.before = () => { f.server.before = undefined; f.server.write(other); }; else f.server.write(other);
    assert.equal((await f.flush()).errors.size, 0); assert.deepEqual(f.cache().changes, []);
    assert.match(f.server.data, /SUMMARY:A/u); assert.match(f.server.data, /LOCATION:Room/u); assert.equal(f.cache().resources[0].data, f.server.data);
  }
});
test('an event that keeps changing ends in review, with this device\'s change kept', async () => {
  const base = create(), f = setup(base); let n = 0;
  await queueCalendarEvent(f.store, f.account, { source: source(base), data: series(base, { title: 'A' }) });
  f.server.before = () => f.server.write(series(base, { location: `Room ${++n}` }));
  await f.flush(); const [change] = f.cache().changes;
  assert.ok(change.conflict); assert.match(change.data, /SUMMARY:A/u); assert.equal(f.server.puts, 0); assert.ok(n <= 4);
});
test('provider calendars with their own write policy are not merged', async () => {
  const base = create(), f = setup(base);
  await queueCalendarEvent(f.store, f.account, { source: source(base), data: series(base, { title: 'A' }) });
  f.server.write(series(base, { location: 'Room' })); await f.flush(() => ({ matchesWrite: () => false, versionOnly: true }));
  assert.ok(f.cache().changes[0].conflict); assert.equal(f.server.puts, 0);
});
test('a moved event whose original another device removed is reported, and an own lost response is not', async () => {
  const data = create();
  const run = async (gone, started) => { const f = setup(data), calls = []; if (gone) f.server.write(null);
    const current = gone ? null : source(data);
    const error = await removeVerifiedCalendarSource(f.transport, source(data), '"1"', current, { started, remember: async (value) => { calls.push(value); } }).then(() => '', ({ message }) => message);
    return [error, calls, f.server.data]; };
  assert.match((await run(true, false))[0], /another device/u);
  assert.deepEqual(await run(true, true), ['', [], null]);
  assert.deepEqual(await run(false, false), ['', [true], null]);
  const f = setup(data); f.server.before = () => f.server.write(null); const calls = [];
  await assert.rejects(removeVerifiedCalendarSource(f.transport, source(data), '"1"', source(data), { remember: async (value) => { calls.push(value); } }), /another device/u);
  assert.deepEqual(calls, [true, false]);
});
test('without the removal callback a calendar move keeps its earlier behavior', async () => {
  const data = create(), side = (transport) => ({ account: { endpoint: calendar, username: 'qa', calendars: [{ url: calendar, visible: true, access: 'writable' }] }, transport, readCache: async () => emptyCalendarCache });
  const target = { calendar, url: calendar + 'm1.ics', data };
  const transport = async (r) => r.url === target.url ? { status: 200, text: data, etag: '"t"' } : { status: 404 };
  const move = { id: 'm1', title: 'Base', source: source(data), destination: target, targetTag: '"t"' };
  assert.equal((await syncCalendarMove(move, side(transport), side(transport), async () => {})).url, target.url);
  await assert.rejects(syncCalendarMove(move, side(transport), side(transport), async () => {}, undefined, async () => {}), /another device/u);
});
