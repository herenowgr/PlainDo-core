// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { CalDavError, DavHttpError, calendarOccurrences, calendarSearchEntries, calendarVersion, changeCalendarEvent, createCalendarEvent, createDavClient,
  discoverCalendars, editCalendarEvent, fetchCalendarChanges, fetchCalendarEvents, parseCalDavRetryAt, readCalendarEvent, removeMovedEvent,
  syncCalendarCache, writeCalendarEvent } from '@plaindo/dav-core';
import { calendarInstant, calendarWallTime, offsetDays, parseCalendar } from '@plaindo/dav-core/calendar';

const base = 'https://calendar.example.test';
const endpoint = base + '/dav/';
const principal = base + '/principal/';
const home = base + '/calendars/';
const personal = home + 'personal/';
const work = home + 'work/';

const xml = (body) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`;
const entry = (href, props) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop>` +
  '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
const collection = (href, privilege) => entry(href, '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>' +
  '<d:displayname>Work &amp; personal</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>' +
  `<d:current-user-privilege-set><d:privilege><d:${privilege}/></d:privilege></d:current-user-privilege-set>`);
const multistatus = (body) => ({ status: 207, text: xml(body) });
const eventData = (id) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:' + id, 'DTSTAMP:20270101T080000Z',
  'DTSTART:20270101T090000Z', 'SUMMARY:Original', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

test('CalDAV parses a future Retry-After delay and all three HTTP-date forms', () => {
  const now = Date.parse('1994-11-06T08:48:00Z');
  const deadline = now + 60_000;
  for (const header of ['60', 'Sun, 06 Nov 1994 08:49:00 GMT', 'Sunday, 06-Nov-94 08:49:00 GMT', 'Sun Nov  6 08:49:00 1994']) {
    assert.equal(parseCalDavRetryAt(header, now), deadline, header);
  }
  assert.equal(parseCalDavRetryAt('999999999999999999999999', now), 8_640_000_000_000_000);
  assert.equal(parseCalDavRetryAt('Sun, 06 Nov 0094 08:49:00 GMT', now), undefined);
  for (const header of [undefined, '', '0', '-1', '+2', '2.5', '2, 3', '1994-11-07', 'Jan, 06 Nov 1994 08:49:00 GMT', 'Sun, 06 Nov 1994 24:49:00 GMT', 'Sun, 31 Nov 1994 08:49:00 GMT', 'Sun, 06 Nov 1994 08:47:00 GMT']) {
    assert.equal(parseCalDavRetryAt(header, now), undefined, header);
  }
});

const brokenEnds = ['BAD', '20270230T100000Z', '20270101T250000Z', '20270101T085959Z'];
for (const end of brokenEnds) test(`DTEND ${end} preserves the saved event without advancing the sync token`, async () => {
  const url = personal + 'a.ics';
  const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:a', 'DTSTART:20270101T090000Z',
    'DTEND:20270101T100000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const member = (href, value) => entry(href, '<d:getetag>"2"</d:getetag>' +
    (value ? '<c:calendar-data><![CDATA[' + value + ']]></c:calendar-data>' : ''));
  const broken = member(url, data.replace(/DTEND:.*/u, 'DTEND:' + end));
  const good = member(personal + 'b.ics', data.replace('UID:a', 'UID:b'));
  const transport = async ({ body }) => body.includes('sync-collection')
    ? multistatus(member(url) + '<d:sync-token>v2</d:sync-token>')
    : multistatus(body.includes('calendar-multiget') ? broken : broken + good);
  assert.deepEqual((await fetchCalendarEvents(transport, personal)).incomplete, [url]);
  assert.equal(await fetchCalendarChanges(transport, personal, '["validated-addresses","v1",""]'), 'full');
  let cache = { calendars: [personal], changes: [], resources: [{ calendar: personal, url, data, etag: '"1"' }] };
  const store = { read: async () => cache, update: async (apply) => (cache = apply(cache)) };
  const account = { calendars: [{ url: personal, visible: true, access: 'writable' }] };
  const errors = await syncCalendarCache(store, account, transport, fetchCalendarEvents, async () => 'v2');
  assert.ok(errors.length);
  assert.equal(cache.versions?.[personal], undefined);
  assert.equal(cache.resources.find((event) => event.url === url).data, data);
  assert.equal(cache.resources.length, 2);
});

test('a report accepts equal endpoints and compares different zones by instant', async () => {
  const report = async (end) => multistatus(entry(personal + 'a.ics', '<c:calendar-data>' +
    eventData('a').replace('DTSTART:20270101T090000Z', 'DTSTART;TZID=Europe/Athens:20270101T090000\r\nDTEND:' + end) +
    '</c:calendar-data>'));
  for (const end of ['20270101T070000Z', '20270101T080000Z']) {
    assert.equal((await fetchCalendarEvents(() => report(end), personal)).length, 1);
  }
  await assert.rejects(fetchCalendarEvents(() => report('20270101T065959Z'), personal), /incomplete/u);
  for (const duplicate of ['DTSTART', 'DTEND']) {
    const invalid = '20270101T080000Z\r\n' + duplicate + ':20270101T090000Z';
    await assert.rejects(fetchCalendarEvents(() => report(invalid), personal), /incomplete/u);
  }
});

test('direct event writes leave invitations, tasks and journals unchanged', async () => {
  const url = personal + 'a.ics';
  const data = eventData('a');
  const invited = data.replace('END:VEVENT', 'ORGANIZER:mailto:a@example.test\r\nATTENDEE:mailto:b@example.test\r\nEND:VEVENT');
  const exception = invited.replace('BEGIN:VEVENT', 'BEGIN:VEVENT\r\nRECURRENCE-ID:20270101T090000Z');
  const series = data.replace('END:VEVENT', 'RRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT');
  for (const text of [invited, data.replaceAll('VEVENT', 'VTODO'), data.replaceAll('VEVENT', 'VJOURNAL'),
    series.replace('END:VCALENDAR', exception.slice(exception.indexOf('BEGIN:VEVENT')))]) {
    const calls = [];
    const transport = async ({ method }) => { calls.push(method); return { status: 200, text, etag: '"1"' }; };
    const resource = await readCalendarEvent(transport, personal, url);
    await assert.rejects(changeCalendarEvent(transport, resource, null), /read-only/u);
    await assert.rejects(writeCalendarEvent(transport, personal, url, resource, data), /read-only/u);
    await assert.rejects(changeCalendarEvent(transport, { ...resource, data }, text), /read-only/u);
    await assert.rejects(createCalendarEvent(transport, personal, 'new', text), /read-only/u);
    await assert.rejects(removeMovedEvent(transport, resource, { remember: async () => calls.push('attempt') }), /read-only/u);
    assert.deepEqual(calls, ['GET']);
  }
});

test('DAV event paths surface a retry deadline without resending requests', async () => {
  const event = { url: personal + 'event.ics', calendar: personal, etag: '"v1"', data: eventData('event') };
  const sent = [];
  const { eventTransport } = createDavClient(endpoint, { fetch: async (_url, request) => {
    sent.push(request.method);
    return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
  } });
  const now = Date.now();
  for (const invoke of [
    () => calendarVersion(eventTransport, personal), () => fetchCalendarEvents(eventTransport, personal),
    () => readCalendarEvent(eventTransport, personal, event.url), () => changeCalendarEvent(eventTransport, event, event.data.replace('Original', 'Edited')),
    () => changeCalendarEvent(eventTransport, event, null),
  ]) {
    await assert.rejects(invoke, (error) => error instanceof CalDavError && error.status === 429 &&
      error.retryAt >= now + 60_000 && error.retryAt <= Date.now() + 60_000);
  }
  assert.deepEqual(sent, ['PROPFIND', 'REPORT', 'GET', 'PUT', 'DELETE']);
  assert.equal(await calendarVersion(async () => ({ status: 503, retryAfter: 'invalid' }), personal), undefined);
});

test('a Retry-After stops queued writes and calendar reads while preserving the cache and journal', async () => {
  const pending = ['first', 'second'].map((name) => ({ calendar: personal, url: personal + name + '.ics', base: null, data: eventData(name) }));
  const resources = [{ calendar: personal, url: personal + 'saved.ics', data: 'cached' }];
  const versions = { [personal]: 'cached-version' };
  let cache = { resources, versions, calendars: [personal], changes: pending };
  const store = { read: async () => cache, update: async (edit) => (cache = edit(cache)) };
  const account = { endpoint, username: 'test', revision: '1', defaultCalendar: personal,
    calendars: [{ url: personal, name: 'Personal', visible: true, access: 'writable' }] };
  const requested = [];
  const transport = async (request) => {
    requested.push([request.method, request.url]);
    return { status: 503, retryAfter: new Date(Date.now() + 60_000).toUTCString() };
  };
  assert.deepEqual(await syncCalendarCache(store, account, transport, undefined, calendarVersion), ['The CalDAV server returned HTTP 503.']);
  assert.deepEqual(requested, [['PUT', pending[0].url]]);
  assert.deepEqual(cache.changes, [{ ...pending[0], attempt: { data: pending[0].data } }, pending[1]]);
  assert.deepEqual(cache.resources, resources);
  assert.deepEqual(cache.versions, versions);
});

test('calendar reads preserve wall-clock boundaries across clock changes', () => {
  const zone = 'Europe/Athens';
  const springGap = calendarInstant('2026-03-29', '03:30', zone);
  assert.equal(springGap.toISOString(), '2026-03-29T00:30:00.000Z');
  assert.equal(calendarWallTime(springGap, zone), '2026-03-29T02:30:00');
  assert.equal(calendarInstant('2026-10-25', '03:30', zone).toISOString(), '2026-10-25T01:30:00.000Z');

  for (const [date, hours] of [['2026-03-29', 23], ['2026-10-25', 25]]) {
    const start = calendarInstant(date, '00:00', zone);
    const end = calendarInstant(offsetDays(date, 1), '00:00', zone);
    assert.equal(end.getTime() - start.getTime(), hours * 3_600_000);
  }
});

test('calendar reads use a supplied VTIMEZONE and resolve floating times in the display zone', () => {
  const calendar = parseCalendar([
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VTIMEZONE', 'TZID:Test/Fixed', 'BEGIN:STANDARD',
    'DTSTART:19700101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530',
    'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:test', 'DTSTART:20260601T090000', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'));
  assert.equal(calendarInstant('2026-06-01', '09:00', 'Test/Fixed', calendar).toISOString(), '2026-06-01T03:30:00.000Z');
  assert.equal(calendarInstant('2026-06-01', '09:00', 'Europe/Athens', calendar).toISOString(), '2026-06-01T06:00:00.000Z');
  assert.throws(() => calendarInstant('2026-06-01', '09:00', 'Test/Unknown'), /Unknown event time zone/u);
});

test('a direct calendar returns only that calendar and decodes names', async () => {
  const calls = [];
  const { calendarTransport } = createDavClient(personal, {
    fetch: async (url, init) => {
      calls.push([url, init.method, init.headers.get('Depth'), init.redirect]);
      return new Response(xml(collection(personal, 'write')), { status: 207 });
    },
  });
  const calendars = await discoverCalendars(personal, calendarTransport);
  assert.deepEqual(calls, [[personal, 'PROPFIND', '0', 'manual']]);
  assert.deepEqual(calendars.map(({ url, name, access }) => [url, name, access]), [[personal, 'Work & personal', 'writable']]);
});

test('general discovery follows well-known, principal and home, and deduplicates by collection URL', async () => {
  const responses = new Map([
    [endpoint, { status: 404 }],
    [base + '/.well-known/caldav', { status: 301, location: '/service/' }],
    [base + '/service/', multistatus(entry('/service/', '<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>'))],
    [principal, multistatus(entry(principal, '<c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>'))],
    [home, multistatus(collection(personal, 'write') + collection(work, 'read') + collection(work.slice(0, -1), 'read'))],
  ]);
  const retrieve = (request) => {
    assert.equal(request.depth, request.url === home ? 1 : 0);
    assert.ok(responses.has(request.url), request.url);
    return responses.get(request.url);
  };
  const { calendarTransport } = createDavClient(endpoint, {
    fetch: async (url, init) => {
      const { status, text, location } = retrieve({ url, depth: Number(init.headers.get('Depth')) });
      return new Response(text ?? null, { status, headers: location ? { Location: location } : undefined });
    },
  });
  const calendars = await discoverCalendars(endpoint, calendarTransport);
  assert.deepEqual(calendars.map(({ url, name, access }) => [url.replace(/\/$/u, ''), name, access]), [
    [personal.slice(0, -1), 'Work & personal', 'writable'], [work.slice(0, -1), 'Work & personal', 'read-only'],
  ]);
  responses.set(home, multistatus(''));
  assert.deepEqual(await discoverCalendars(endpoint, calendarTransport), []);
});

test('discovery propagates access errors and timeouts and rejects a redirect loop or another site', async () => {
  for (const status of [401, 403]) {
    await assert.rejects(discoverCalendars(endpoint, async () => ({ status })),
      (error) => error instanceof CalDavError && error.status === status);
  }
  await assert.rejects(discoverCalendars(endpoint, async () => { throw new Error('test timeout'); }), /test timeout/u);
  await assert.rejects(discoverCalendars(endpoint, async () => ({ status: 307, location: endpoint })), /redirected discovery repeatedly/u);
  const calls = [];
  await assert.rejects(discoverCalendars(endpoint, async ({ url }) => {
    calls.push(url);
    return { status: 302, location: 'https://different.example.org/' };
  }), /final CalDAV URL/u);
  assert.deepEqual(calls, [endpoint]);
});

test('DAV XML rejects malformed data, wrong namespaces and declarations of entities', async () => {
  for (const text of ['<d:multistatus xmlns:d="DAV:">', '<multistatus/>',
    '<!DOCTYPE d:multistatus [<!ENTITY test "sample">]>' + xml('')]) {
    await assert.rejects(discoverCalendars(endpoint, async () => ({ status: 207, text })), /valid CalDAV discovery data/u);
  }
});

test('REPORT reads iCalendar without browser globals and stale writes retain the server version', async () => {
  const url = personal + 'walk.ics';
  const data = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:walk', 'DTSTART:20260329T120000Z',
    'SUMMARY:Coffee & walk', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const xmlData = data.replaceAll('&', '&amp;');
  const { eventTransport } = createDavClient(endpoint, {
    fetch: async (target, init) => {
      if (init.method === 'REPORT') {
        assert.equal(target, personal);
        assert.equal(init.headers.get('Depth'), '1');
        return new Response(xml(entry(url, `<d:getetag>"v1"</d:getetag><c:calendar-data>${xmlData}</c:calendar-data>`)), { status: 207 });
      }
      assert.equal(init.method, 'PUT');
      assert.equal(init.headers.get('If-Match'), '"v1"');
      assert.equal(init.headers.get('If-None-Match'), null);
      return new Response(null, { status: 412 });
    },
  });
  const events = await fetchCalendarEvents(eventTransport, personal);
  assert.deepEqual(events, [{ url, calendar: personal, etag: '"v1"', data: data.replaceAll('\r\n', '\n') }]);
  await assert.rejects(changeCalendarEvent(eventTransport, events[0], data.replace('walk', 'visit')),
    (error) => error instanceof CalDavError && error.status === 412);
});

test('WebDAV probes and lists resources with DAV namespaces and rejects invalid multistatus responses', async () => {
  const target = base + '/files/';
  const member = target + '%CE%B1.txt';
  const root = entry('/files/', '<d:resourcetype><d:collection/></d:resourcetype>');
  let others = entry(member, '<d:resourcetype/><d:getetag>W/"old"</d:getetag>');
  const client = createDavClient(target, {
    fetch: async (url, init) => {
      assert.equal(url, target);
      assert.equal(init.method, 'PROPFIND');
      assert.match(init.body, /<d:propfind xmlns:d="DAV:">/u);
      assert.match(init.body, /<d:getetag\s*\/>/u);
      return new Response(xml(root + (init.headers.get('Depth') === '1' ? others : '')), { status: 207 });
    },
  });
  assert.deepEqual(await client.stat(target), { url: target, collection: true, etag: undefined });
  assert.deepEqual(await client.list(target), [{ url: member, collection: false, etag: 'W/"old"' }]);
  others = entry('https://outside.example/files/leak', '<d:resourcetype/>');
  await assert.rejects(client.list(target), /invalid WebDAV listing/u);
  others = '<d:response><d:href>/files/gone</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>';
  await assert.rejects(client.list(target), (error) => error instanceof DavHttpError && error.status === 404);
});

test('WebDAV preserves conditionals, response headers, binary streams and the origin boundary', async () => {
  const target = base + '/files/';
  const member = target + 'image.bin';
  const bytes = Uint8Array.of(0, 0xff, 0x80);
  const abort = new AbortController();
  const calls = [];
  const client = createDavClient(target, {
    signal: abort.signal,
    headers: { Authorization: 'Bearer fixture' },
    fetch: async (url, init) => {
      const { method, headers, body } = init;
      calls.push([method, headers.get('If-Match'), headers.get('If-None-Match')]);
      assert.ok(url === target || url === member);
      assert.equal(headers.get('Authorization'), 'Bearer fixture');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.signal, abort.signal);
      init.signal.throwIfAborted();
      if (method === 'PUT') assert.equal(body, bytes);
      if (method === 'GET') return new Response(bytes);
      if (method === 'DELETE') return new Response(null, { status: 412 });
      if (method === 'MKCOL') return new Response(null, { status: 201, headers: { Location: '/files/' } });
      return new Response(null, { status: method === 'HEAD' ? 200 : 201, headers: { ETag: '"v2"' } });
    },
  });
  assert.equal((await client.create(member, bytes, 'application/octet-stream')).status, 201);
  assert.equal((await client.update(member, bytes, 'application/octet-stream', '"v1"')).headers.get('ETag'), '"v2"');
  assert.equal((await client.remove(member, '"v1"')).status, 412);
  assert.equal((await client.head(member)).headers.get('ETag'), '"v2"');
  const download = await client.get(member);
  assert.equal(download.bodyUsed, false);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  assert.equal((await client.makeCollection(target)).headers.get('Location'), '/files/');
  assert.throws(() => client.remove(member, 'W/"v1"'), /strong ETag/u);
  assert.throws(() => client.get('https://outside.example/file'), /allowed origin/u);
  assert.deepEqual(calls, [['PUT', null, '*'], ['PUT', '"v1"', null], ['DELETE', '"v1"', null],
    ['HEAD', null, null], ['GET', null, null], ['MKCOL', null, null]]);
  abort.abort();
  await assert.rejects(client.get(member), { name: 'AbortError' });
});

test('a cancelled recurrence exception without DTSTART suppresses that occurrence', async () => {
  const url = personal + 'series.ics';
  const data = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:daily', 'DTSTART;VALUE=DATE:20260330', 'RRULE:FREQ=DAILY;COUNT=3',
    'SUMMARY:Daily meeting', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:daily', 'RECURRENCE-ID;VALUE=DATE:20260331', 'STATUS:CANCELLED', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');
  const [resource] = await fetchCalendarEvents(async () =>
    multistatus(entry(url, `<d:getetag>"series"</d:getetag><c:calendar-data>${data}</c:calendar-data>`)), personal);
  assert.ok(resource);
  assert.deepEqual(calendarOccurrences(resource, '2026-03-30', '2026-04-02').map(({ date }) => date), ['2026-03-30', '2026-04-01']);
  assert.deepEqual(calendarSearchEntries(resource).map(({ date }) => date), ['2026-03-30']);
  assert.doesNotMatch(resource.data, /DTSTART;VALUE=DATE:20260331/u);
});

test('create retries confirm saved content after a 412 or a lost response', async () => {
  const data = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:retry', 'DTSTART:20260329T120000Z',
    'SUMMARY:Requested event', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  for (const timeout of [false, true]) {
    const lostResponse = new Error('test timeout');
    let remote = data.replace('Requested event', 'A different version with the same UID');
    const requests = [];
    const transport = async ({ method, create, body, url }) => {
      requests.push(method);
      assert.equal(url, personal + 'retry.ics');
      if (method === 'GET') return { status: 200, text: remote };
      assert.equal(create, true);
      assert.equal(body, data);
      if (timeout) throw lostResponse;
      return { status: 412 };
    };
    await assert.rejects(createCalendarEvent(transport, personal, 'retry', data), (error) =>
      timeout ? error === lostResponse : error instanceof CalDavError && error.status === 412);
    assert.deepEqual(requests, ['PUT', 'GET']);
    remote = data.replaceAll('\r\n', '\n');
    await createCalendarEvent(transport, personal, 'retry', data);
    if (timeout) {
      remote = data.replace('VERSION:2.0', 'VERSION:2.0\r\nPRODID:-//Open-Xchange//Test//EN')
        .replace('DTSTART:20260329T120000Z', 'DTSTART:20260329T120000Z\r\nDTEND:20260329T120000Z');
      requests.length = 0;
      await createCalendarEvent(transport, personal, 'retry', data);
      assert.deepEqual(requests, ['PUT', 'GET']);
    }
  }
});

const seriesData = (start, end, rule) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN', 'BEGIN:VEVENT', 'UID:s@t',
  'DTSTAMP:20260101T000000Z', start, end, 'RRULE:' + rule, 'SUMMARY:x', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
const seriesDates = (data) => calendarOccurrences({ calendar: personal, url: personal + 's.ics', data, etag: '"1"' }, '2026-01-01', '2027-12-31');
function moveSeries(data, change) {
  const before = seriesDates(data);
  const output = editCalendarEvent(before[0], 'series', { ...before[0].series, ...change });
  const after = seriesDates(output);
  return { before: before.length, count: after.length, last: after.at(-1).date, rule: /RRULE:(.*)\r\n/u.exec(output)[1] };
}

test('moving a series shifts the dates and times of individual changes with their anchors', () => {
  const data = seriesData('DTSTART:20270103T100000Z', 'DTEND:20270103T110000Z', 'FREQ=DAILY;COUNT=3');
  const [, second] = seriesDates(data);
  for (const change of [{}, { start: '10:45', end: '11:15' }]) {
    const edited = editCalendarEvent(second, 'instance', { ...second.draft, title: 'Second', ...change });
    const [first] = seriesDates(edited);
    const moved = editCalendarEvent(first, 'series', { ...first.series, date: '2027-01-05', endDate: '2027-01-05',
      start: '11:00', end: '12:00' });
    const saved = seriesDates(moved);
    assert.deepEqual(saved.map(({ title, draft }) => [title, draft.date, draft.start, draft.endDate, draft.end]), [
      ['x', '2027-01-05', '11:00', '2027-01-05', '12:00'],
      ['Second', '2027-01-06', change.start ? '11:45' : '11:00', '2027-01-06', change.end ? '12:15' : '12:00'],
      ['x', '2027-01-07', '11:00', '2027-01-07', '12:00'],
    ]);
    assert.equal(saved[1].recurrence.toString(), '2027-01-06T11:00:00Z');
  }
});

test('moving an exception to a clock change preserves its local start and elapsed duration', () => {
  const data = seriesData('DTSTART;TZID=Europe/Athens:20270320T010000', 'DTEND;TZID=Europe/Athens:20270320T020000', 'FREQ=DAILY;COUNT=3');
  const [, second] = seriesDates(data);
  const edited = editCalendarEvent(second, 'instance', { ...second.draft, start: '02:30', end: '03:30' });
  const [first] = seriesDates(edited);
  const moved = editCalendarEvent(first, 'series', { ...first.series, date: '2027-03-27', endDate: '2027-03-27' });
  const { draft } = seriesDates(moved)[1];
  assert.deepEqual([draft.date, draft.start, draft.end, draft.zone], ['2027-03-28', '02:30', '04:30', 'Europe/Athens']);
  const inGap = editCalendarEvent(second, 'instance', { ...second.draft, start: '03:30', end: '04:30' });
  const [earlier] = seriesDates(inGap);
  assert.throws(() => editCalendarEvent(earlier, 'series', { ...earlier.series, date: '2027-03-27', endDate: '2027-03-27' }),
    /does not exist/u);
});

test('a UTC end is shown in the start zone on either side of the New York clock change', () => {
  for (const [day, end] of [['20270314', '063000'], ['20271107', '053000'], ['20271107', '063000']]) {
    const data = seriesData('DTSTART;TZID=America/New_York:' + day + 'T003000',
      'DTEND:' + day + 'T' + end + 'Z', 'FREQ=DAILY;COUNT=1');
    const [entry] = calendarSearchEntries({ calendar: personal, url: personal + 'trip.ics', data, etag: '"1"' });
    assert.equal(entry.draft.end, '01:30');
    assert.equal(entry.series.end, '01:30');
  }
});

test('moving a series keeps individually changed all-day and timed formats', () => {
  const timed = seriesData('DTSTART:20270103T100000Z', 'DTEND:20270103T110000Z', 'FREQ=DAILY;COUNT=3');
  const allDay = seriesData('DTSTART;VALUE=DATE:20270103', 'DTEND;VALUE=DATE:20270104', 'FREQ=DAILY;COUNT=3');
  for (const [data, change] of [[timed, { allDay: true }], [allDay, { allDay: false, zone: 'UTC', start: '10:00', end: '11:00' }]]) {
    const [, second] = seriesDates(data);
    const edited = editCalendarEvent(second, 'instance', { ...second.draft, ...change });
    const [first] = seriesDates(edited);
    const moved = editCalendarEvent(first, 'series', { ...first.series, date: '2027-01-05', endDate: '2027-01-05',
      start: '09:00', end: '10:00' });
    const { draft } = seriesDates(moved)[1];
    assert.deepEqual([draft.allDay, draft.date, draft.endDate], [change.allDay, '2027-01-06', '2027-01-06']);
    if (!draft.allDay) assert.deepEqual([draft.start, draft.end, draft.zone], ['10:00', '11:00', 'UTC']);
  }
});

test('moving a series keeps every occurrence inside UNTIL', () => {
  const start = 'DTSTART;TZID=Europe/Athens:20261221T100000', end = 'DTEND;TZID=Europe/Athens:20261221T110000';
  const later = { start: '11:00', end: '12:00' }, earlier = { start: '08:00', end: '09:00' };
  const nextDay = { date: '2026-12-22', endDate: '2026-12-22' }, dayBefore = { date: '2026-12-20', endDate: '2026-12-20' };
  // UNTIL at the last start, at the end of that day, and before the start of a day that never happens.
  for (const until of ['20261223T080000Z', '20261223T215959Z', '20261224T070000Z']) {
    const data = seriesData(start, end, 'FREQ=DAILY;UNTIL=' + until);
    for (const [change, last] of [[later, '2026-12-23'], [earlier, '2026-12-23'], [nextDay, '2026-12-24'], [dayBefore, '2026-12-22'],
      [{ zone: 'America/New_York' }, '2026-12-23'], [{ zone: 'Asia/Tokyo' }, '2026-12-23'], [{ ...nextDay, ...later }, '2026-12-24']]) {
      const moved = moveSeries(data, change);
      assert.deepEqual([moved.before, moved.count, moved.last], [3, 3, last], until + ' ' + JSON.stringify(change));
    }
    assert.equal(moveSeries(data, { title: 'y' }).rule, 'FREQ=DAILY;UNTIL=' + until);
  }
  // An UNTIL that still covers the same days stays as it was written.
  assert.equal(moveSeries(seriesData(start, end, 'FREQ=DAILY;UNTIL=20261223T215959Z'), later).rule, 'FREQ=DAILY;UNTIL=20261223T215959Z');
});

test('moving floating, all-day, weekday and hourly series keeps their last occurrence', () => {
  const later = { start: '11:00', end: '12:00' }, nextDay = { date: '2026-12-22', endDate: '2026-12-22' };
  const floating = seriesData('DTSTART:20261221T100000', 'DTEND:20261221T110000', 'FREQ=DAILY;UNTIL=20261223T100000');
  assert.equal(moveSeries(floating, later).count, 3);
  assert.equal(moveSeries(floating, nextDay).count, 3);
  const allDay = seriesData('DTSTART;VALUE=DATE:20261221', 'DTEND;VALUE=DATE:20261222', 'FREQ=DAILY;UNTIL=20261223');
  assert.deepEqual(moveSeries(allDay, nextDay), { before: 3, count: 3, last: '2026-12-24', rule: 'FREQ=DAILY;UNTIL=20261224' });
  const zoned = (rule) => seriesData('DTSTART;TZID=Europe/Athens:20261221T100000', 'DTEND;TZID=Europe/Athens:20261221T101500', rule);
  const weekdays = moveSeries(zoned('FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261230T080000Z'), later);
  assert.deepEqual([weekdays.before, weekdays.count, weekdays.last], [4, 4, '2026-12-30']);
  const hourly = moveSeries(zoned('FREQ=HOURLY;UNTIL=20261221T100000Z'), { start: '11:00', end: '11:15' });
  assert.deepEqual([hourly.before, hourly.count], [3, 3]);
  // Across the October clock change.
  const autumn = moveSeries(seriesData('DTSTART;TZID=Europe/Athens:20261023T100000', 'DTEND;TZID=Europe/Athens:20261023T110000',
    'FREQ=DAILY;UNTIL=20261026T080000Z'), later);
  assert.deepEqual([autumn.before, autumn.count, autumn.last], [4, 4, '2026-10-26']);
});

test('calendar changes tolerate the collection row and fall back to a full read for unusable reports', async () => {
  const url = personal + 'a.ics', path = '/calendars/personal/';
  const data = seriesData('DTSTART:20261221T080000Z', 'DTEND:20261221T090000Z', 'FREQ=DAILY;COUNT=1');
  const previous = JSON.stringify(['validated-addresses', 't1', '']);
  const tag = (value) => `<d:getetag>"${value}"</d:getetag>`;
  const event = entry(path + 'a.ics', tag(2) + '<c:calendar-data>' + data + '</c:calendar-data>');
  const token = (value) => `<d:sync-token>${value}</d:sync-token>`;
  const read = (report, multiget = event) => fetchCalendarChanges(async ({ body }) =>
    multistatus(body.includes('sync-collection') ? report : multiget), personal, previous);
  const change = entry(path + 'a.ics', tag(2));
  const own = await read(entry(path, tag('c')) + change + token('t2'));
  assert.deepEqual([own.events.map((item) => item.url), [...own.replaced]], [[url], [url]]);
  const idle = await read(entry(path, tag('c')) + token('t1'));
  assert.deepEqual([idle.events.length, idle.version], [0, previous]);
  for (const report of [change + token('t1'), change, change + change + token('t2'), entry('/calendars/work/a.ics', tag(2)) + token('t2'),
    entry(path + 'a.ics', '') + token('t2')]) assert.equal(await read(report), 'unsupported');
  assert.equal(await read(change + token('t2'), ''), 'full');
  assert.equal(await read(change + token('t2'), entry(path + 'a.ics', tag(2))), 'full');

  let cache = { calendars: [personal], resources: [], changes: [], versions: { [personal]: previous } };
  const store = { read: async () => cache, update: async (apply) => (cache = apply(cache)) };
  const calendars = [{ url: personal, name: 'c', access: 'writable', visible: true }];
  let full = 0;
  const sync = () => syncCalendarCache(store, { calendars }, async () => multistatus(change + token('t1')),
    async () => { full++; return [{ calendar: personal, url, data, etag: '"2"' }]; }, async () => 'v2',
    undefined, undefined, undefined, undefined, undefined, fetchCalendarChanges);
  assert.deepEqual(await sync(), []);
  assert.deepEqual(await sync(), []);
  assert.deepEqual([full, cache.resources.length], [1, 1]);
});

test('a full calendar report preserves good rows while a bad delta requires a full read', async () => {
  const data = seriesData('DTSTART:20261221T080000Z', 'DTEND:20261221T090000Z', 'FREQ=DAILY;COUNT=1');
  const url = personal + 'good.ics';
  const broken = personal + 'bad.ics';
  const tagged = '<d:getetag>"v2"</d:getetag>';
  const good = entry(url, tagged + '<c:calendar-data>' + data + '</c:calendar-data>');
  const bad = entry(broken, tagged + '<c:calendar-data>broken calendar</c:calendar-data>');
  const snapshot = await fetchCalendarEvents(async () => multistatus(good + bad), personal);
  // XML normalizes CRLF to LF before CalDAV interprets calendar-data.
  assert.deepEqual([...snapshot], [{ calendar: personal, url, data: data.replaceAll('\r\n', '\n'), etag: '"v2"' }]);
  assert.deepEqual(snapshot.incomplete, [broken]);
  const methods = [];
  const delta = await fetchCalendarChanges(async ({ method, body, reportDepth }) => {
    methods.push([method, reportDepth]);
    if (body.includes('sync-collection')) {
      return multistatus(entry(broken, tagged) + '<d:sync-token>v2</d:sync-token>');
    }
    assert.match(body, /calendar-multiget/u);
    return multistatus(bad);
  }, personal, '["validated-addresses","v1",""]');
  assert.equal(delta, 'full');
  assert.deepEqual(methods, [['REPORT', '0'], ['REPORT', 'omit']]);
});

test('a full calendar report ignores a valid VTODO-only resource', async () => {
  const data = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VTODO',
    'UID:todo', 'DTSTAMP:20261221T000000Z', 'SUMMARY:Water the plants', 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
  const report = multistatus(entry(personal + 'todo.ics', '<d:getetag>"todo"</d:getetag><c:calendar-data>' + data + '</c:calendar-data>'));
  assert.deepEqual(await fetchCalendarEvents(async () => report, personal), []);
});

test('a malformed VTODO cannot replace a cached event in a full report', async () => {
  const url = personal + 'a.ics';
  const event = { url, calendar: personal, etag: '"1"',
    data: seriesData('DTSTART:20261221T080000Z', 'DTEND:20261221T090000Z', 'FREQ=DAILY;COUNT=1') };
  let cache = { calendars: [personal], resources: [event], changes: [] };
  const store = { read: async () => cache, update: async (apply) => (cache = apply(cache)) };
  const account = { calendars: [{ url: personal, visible: true }] };
  const report = (properties) => multistatus(entry(url, '<c:calendar-data>BEGIN:VCALENDAR\nVERSION:2.0\n' +
    'PRODID:-//Test//EN\nBEGIN:VTODO\n' + properties + '\nEND:VTODO\nEND:VCALENDAR\n</c:calendar-data>'));
  for (const properties of ['UID:todo\nUID:duplicate', 'UID:todo\nUID:duplicate\nDTSTAMP:20261221T000000Z', 'UID:todo']) {
    const errors = await syncCalendarCache(store, account, async () => report(properties));
    assert.deepEqual({ resources: cache.resources, errors },
      { resources: [event], errors: ['The server returned an incomplete calendar.'] });
  }
});
