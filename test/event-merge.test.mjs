// SPDX-License-Identifier: MIT
// Two devices change one calendar object. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarOccurrences, calendarSearchEntries, editCalendarEvent, emptyCalendarCache, emptyEventDraft, flushCalendarChanges,
  newCalendarEvent, queueCalendarEvent, resolveCalendarConflict, syncCalendarMove, visibleCalendarEvents } from '@plaindo/dav-core';
import { removeVerifiedCalendarSource } from '@plaindo/gtdtxt-dav';
import { mergeCalendarData } from '../packages/dav-core/dist/eventMerge.js';

const day = '2026-12-21', calendar = 'https://qa.test/cal/', url = calendar + 'e1.ics';
const create = (fields = {}) => newCalendarEvent({ ...emptyEventDraft(day, calendar), title: 'Base', zone: 'UTC', ...fields }, 'e1');
const daily = () => create({ repeat: 'FREQ=DAILY;COUNT=5' });
const source = (data) => ({ calendar, url, data, etag: '"1"' });
const series = (data, change) => { const entry = { ...calendarSearchEntries(source(data))[0], writable: true }; return editCalendarEvent(entry, 'series', { ...entry.series, ...change }); };
const instance = (data, index, change) => { const entry = { ...calendarOccurrences(source(data), '2026-12-20', '2026-12-28')[index], writable: true };
  return editCalendarEvent(entry, 'instance', change && { ...entry.draft, ...change }); };
const titles = (data) => calendarOccurrences(source(data), '2026-12-20', '2026-12-28').map(({ title }) => title);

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
test('a queued change stays in review when the server event becomes an invitation, including after a 412', async () => {
  for (const race of [false, true]) {
    const base = create(), f = setup(base), local = series(base, { title: 'Local' });
    const invitation = base.replace('END:VEVENT', 'ORGANIZER:mailto:a@example.test\r\nATTENDEE:mailto:b@example.test\r\nEND:VEVENT');
    await queueCalendarEvent(f.store, f.account, { source: source(base), data: local });
    const attempts = [];
    if (!race) f.server.write(invitation);
    f.server.before = ({ etag }) => {
      attempts.push(etag);
      if (race && attempts.length === 1) f.server.write(invitation);
    };
    await f.flush();
    const [change] = f.cache().changes;
    assert.deepEqual(attempts, race ? ['"1"'] : []);
    assert.equal(f.server.data, invitation);
    assert.equal(change.data, local);
    assert.equal(change.conflict.server.data, invitation);
    await assert.rejects(resolveCalendarConflict(f.store, f.account, url, change.conflict.id, 'device'), /cannot be written/u);
    await resolveCalendarConflict(f.store, f.account, url, change.conflict.id, 'server');
    assert.deepEqual(f.cache().changes, []);
    assert.equal(f.cache().resources[0].data, invitation);
  }
});
test('an invitation on an exception protects the whole resource from edits and deletions', async () => {
  const base = daily();
  const invitation = instance(base, 1, { title: 'Invited' })
    .replace(/END:VEVENT(?=\r?\nEND:VCALENDAR)/u, 'ATTENDEE:mailto:b@example.test\r\nEND:VEVENT');
  const entries = calendarSearchEntries(source(invitation));
  assert.equal(entries.length, 2);
  assert.ok(entries.every(({ editRestriction }) => editRestriction === 'schedule'));
  for (const original of [base, invitation]) {
    const f = setup(original);
    const local = original === base ? series(base, { title: 'Local' }) : null;
    await queueCalendarEvent(f.store, f.account, { source: source(original), data: local });
    if (original === base) f.server.write(invitation);
    await f.flush();
    assert.equal(f.server.puts, 0);
    assert.equal(f.cache().changes[0].conflict.server.data, invitation);
    assert.equal(f.cache().changes[0].data, local);
  }
});
test('a queued edit retains both versions for review if the server reply cannot be parsed', async () => {
  const base = create(), f = setup(base), local = series(base, { title: 'Local' });
  await queueCalendarEvent(f.store, f.account, { source: source(base), data: local });
  f.server.write('unreadable calendar');
  await f.flush();
  const [change] = f.cache().changes;
  assert.equal(f.server.puts, 0);
  assert.equal(change.data, local);
  assert.equal(change.conflict.server.data, 'unreadable calendar');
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

test('a mutable removal journal cannot turn the first 404 into a retry', async () => {
  const event = source(create());
  const attempt = { started: false, async remember(value) { this.started = value; } };
  const remove = () => removeVerifiedCalendarSource(async () => ({ status: 404 }), event, event.etag, event, attempt);
  await assert.rejects(remove(), /another device/u);
  assert.equal(attempt.started, false);
  attempt.started = true;
  await remove();
  assert.equal(attempt.started, true);
});

test('a direct move of an invitation or a series stops before creating a copy or removing the original', async () => {
  const plain = create(), { account } = setup(plain);
  const side = { account, readCache: async () => emptyCalendarCache, transport: async () => assert.fail('Unexpected DAV request') };
  for (const data of [daily(), plain.replace('END:VEVENT', 'ATTENDEE:mailto:a@example.test\r\nEND:VEVENT')]) {
    for (const targetTag of [undefined, '"2"']) {
      for (const [from, to] of [[data, plain], [plain, data]]) {
        const move = { source: source(from), destination: { calendar, url: calendar + 'copy.ics', data: to }, targetTag };
        await assert.rejects(syncCalendarMove(move, side, side, async () => {}), /standalone/u);
      }
    }
  }
});

test('a calendar move requires a distinct event address even when retrying a confirmed copy', async () => {
  const data = create(), { account } = setup(data);
  const resources = new Map([[url, source(data)]]);
  const calls = [];
  const transport = async (request) => {
    calls.push(request.method);
    const current = resources.get(request.url);
    if (request.method === 'GET') return current ? { status: 200, text: current.data, etag: current.etag } : { status: 404 };
    if (request.method === 'PUT' && request.create && !current) {
      resources.set(request.url, { data: request.body, etag: '"2"' });
      return { status: 201 };
    }
    if (request.method === 'DELETE' && current?.etag === request.etag) {
      resources.delete(request.url);
      return { status: 204 };
    }
    return { status: 412 };
  };
  const side = { account, transport, readCache: async () => emptyCalendarCache };
  const move = (to, targetTag) => syncCalendarMove({ id: 'm1', title: 'Base', source: source(data), targetTag,
    destination: { calendar, url: to, data } }, side, side, async () => { calls.push('remember'); });
  for (const to of [url, 'https://QA.test:443/cal/%651.ics']) {
    for (const tag of [undefined, '"1"']) await assert.rejects(move(to, tag), /different/u);
  }
  assert.deepEqual(calls, []);
  const destination = calendar + 'm1.ics';
  await move(destination);
  assert.deepEqual([...resources], [[destination, { data, etag: '"2"' }]]);
});
test('without the removal callback a calendar move keeps its earlier behavior', async () => {
  const data = create(), side = (transport) => ({ account: { endpoint: calendar, username: 'qa', calendars: [{ url: calendar, visible: true, access: 'writable' }] }, transport, readCache: async () => emptyCalendarCache });
  const target = { calendar, url: calendar + 'm1.ics', data };
  const transport = async (r) => r.url === target.url ? { status: 200, text: data, etag: '"t"' } : { status: 404 };
  const move = { id: 'm1', title: 'Base', source: source(data), destination: target, targetTag: '"t"' };
  assert.equal((await syncCalendarMove(move, side(transport), side(transport), async () => {})).url, target.url);
  await assert.rejects(syncCalendarMove(move, side(transport), side(transport), async () => {}, undefined, async () => {}), /another device/u);
});

test('a later undo survives a lost write receipt and an unrelated server edit', async () => {
  const base = create(), f = setup(base), interim = series(base, { title: 'Interim' });
  await queueCalendarEvent(f.store, f.account, { source: source(base), data: interim });
  await flushCalendarChanges(f.store, f.account, async (request) => {
    const reply = await f.transport(request);
    if (request.method === 'PUT') throw new Error('offline');
    return reply;
  });
  assert.equal(f.server.data, interim);
  const latest = series(interim, { title: 'Base' });
  await queueCalendarEvent(f.store, f.account, { source: visibleCalendarEvents(f.cache())[0], data: latest });
  await f.store.update((cache) => JSON.parse(JSON.stringify(cache)));
  f.server.write(series(interim, { location: 'Room' }));
  await f.flush();
  const [change] = f.cache().changes;
  assert.equal(change.data, latest);
  assert.equal(change.conflict.server.data, f.server.data);
  assert.equal(f.server.puts, 1);
});

test('a UTC exclusion conflicts only with the same occurrence in Athens', async () => {
  const base = create({ zone: 'Europe/Athens', repeat: 'FREQ=DAILY;COUNT=5' });
  const removed = instance(base, 1, null).replace('EXDATE;TZID=Europe/Athens:20261222T090000', 'EXDATE:20261222T070000Z');
  assert.match(removed, /EXDATE:20261222T070000Z/u);
  for (const index of [1, 2]) {
    const f = setup(base), local = instance(base, index, { title: 'Local' });
    await queueCalendarEvent(f.store, f.account, { source: source(base), data: local });
    f.server.write(removed);
    await f.flush();
    if (index === 1) {
      assert.equal(f.server.puts, 0);
      assert.equal(f.cache().changes[0].conflict.server.data, removed);
      assert.equal(f.cache().changes[0].data, local);
    } else {
      assert.deepEqual(titles(f.server.data), ['Base', 'Local', 'Base', 'Base']);
      assert.deepEqual(f.cache().changes, []);
    }
  }
});

test('a matching version cannot replace a content check, with or without a provider policy', async () => {
  for (const [etag, policy] of [[undefined, true], ['"2"', true], ['"2"', false]]) {
    const base = create(), f = setup(base), local = series(base, { title: 'Requested' });
    await queueCalendarEvent(f.store, f.account, { source: source(base), data: local });
    const transport = async (request) => {
      if (request.method !== 'PUT') return f.transport(request);
      f.server.write(series(base, { title: 'Other' }));
      return { status: 204, etag };
    };
    await flushCalendarChanges(f.store, f.account, transport, () => true,
      policy ? () => ({ versionOnly: true, matchesWrite: () => false }) : undefined);
    const [change] = f.cache().changes;
    assert.equal(change.data, local);
    assert.equal(change.conflict.server.data, f.server.data);
  }
});

test('a known Open-Xchange rewrite still confirms a queued edit under the returned version', async () => {
  const base = create(), f = setup(base), local = series(base, { title: 'Requested' });
  const rewritten = local.replace('-//PlainDo//Calendar//EN', '-//Open-Xchange//Test//EN');
  await queueCalendarEvent(f.store, f.account, { source: source(base), data: local });
  await flushCalendarChanges(f.store, f.account, async (request) => {
    if (request.method !== 'PUT') return f.transport(request);
    f.server.write(rewritten);
    return { status: 204, etag: '"2"' };
  });
  assert.deepEqual(f.cache().changes, []);
  assert.equal(f.cache().resources[0].data, rewritten);
});
