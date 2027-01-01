// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { CalendarResponseTooLarge, CalDavError, createDavClient, parseCalDavMultistatus,
  probeDavWrites, verifyDavPut } from '@plaindo/dav-core';

const url = 'https://storage.example.test/dav/';
const headers = { ETag: '"v1"', 'Retry-After': '60' };

test('PUT recovery checks the bytes and strong ETag together and never repeats a write', async () => {
  const bytes = new Uint8Array([0xff, 0x00, 0x80]);
  const calls = [];
  let result;
  const client = createDavClient(url, { fetch: async (_, { method }) => {
    calls.push(method);
    return result;
  } });
  assert.deepEqual(await verifyDavPut(client, url, bytes, 412), { state: 'precondition-failed' });
  assert.equal(calls.length, 0);
  const offline = { get: async () => { throw new Error('offline'); } };
  assert.deepEqual(await verifyDavPut(offline, url, bytes, 'unknown'), { state: 'unverified' });
  for (const [response, expected] of [
    [new Response(bytes, { headers }), { state: 'matched', etag: '"v1"' }],
    [new Response(bytes, { headers: { ETag: 'W/"v1"' } }), { state: 'unverified' }],
    [new Response(bytes), { state: 'unverified' }],
    [new Response(bytes.slice(1), { headers }), { state: 'different' }],
    [new Response(bytes.slice(0, 2), { headers }), { state: 'different' }],
    [new Response(new Uint8Array([...bytes, 1]), { headers }), { state: 'different' }],
    [new Response(null, { status: 404 }), { state: 'missing' }],
    [new Response(bytes, { status: 206, headers }), { state: 'unverified' }],
    [new Response(null, { status: 503 }), { state: 'unverified' }],
    [Response.error(), { state: 'unverified' }],
  ]) {
    result = response;
    const count = calls.length;
    assert.deepEqual(await verifyDavPut(client, url, bytes, 'unknown'), expected);
    assert.deepEqual(calls.slice(count), ['GET']);
  }
});

test('PUT recovery waits for a complete GET even after all expected bytes arrive', async () => {
  const bytes = Uint8Array.of(0x00, 0xff);
  for (const interrupted of [false, true]) {
    let offset = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (offset < bytes.length) controller.enqueue(Uint8Array.of(bytes[offset++]));
        else if (interrupted) controller.error(new Error('connection lost'));
        else controller.close();
      },
    });
    const client = { get: async () => new Response(body, { headers }) };
    assert.deepEqual(await verifyDavPut(client, url, bytes, 'unknown'),
      interrupted ? { state: 'unverified' } : { state: 'matched', etag: '"v1"' });
  }
});

for (const [mode, state, cleaned] of [
  ['normal', 'compatible', true], ['same version', 'incompatible', true],
  ['stale accepted', 'incompatible', true], ['replace accepted', 'incompatible', true],
  ['external change', 'inconclusive', false], [403, 'refused', false],
  [503, 'inconclusive', false], [412, 'inconclusive', false],
]) test('WebDAV write probe: ' + mode, async () => {
  let file, etag, removed = 0;
  const paths = new Set();
  const client = createDavClient(url, { fetch: async (target, { method, headers, body }) => {
    paths.add(target);
    if (method === 'GET') return new Response(file, { headers: { ETag: etag } });
    if (method === 'DELETE') {
      removed++;
      assert.equal(headers.get('If-Match'), etag);
      return new Response(null, { status: 204 });
    }
    assert.equal(method, 'PUT');
    if (typeof mode === 'number') return new Response(null, { status: mode });
    if (file) {
      assert.equal(body.length, file.length);
      const create = headers.get('If-None-Match') === '*';
      if (create ? mode !== 'replace accepted' : headers.get('If-Match') !== etag && mode !== 'stale accepted') {
        if (mode === 'external change') { file = 'external'; etag = '"outside"'; }
        return new Response(null, { status: 412 });
      }
    }
    const status = file ? 204 : 201;
    file = body;
    etag = status === 201 || mode === 'same version' ? '"v1"' : '"v2"';
    return new Response(null, { status });
  } });
  const result = await probeDavWrites(client, url);
  assert.deepEqual(result, { state, cleaned, url: result.url });
  assert.deepEqual([...paths], [result.url]);
  assert.match(result.url, /^https:\/\/storage\.example\.test\/dav\/plaindo-check-[a-f0-9-]+\.txt$/);
  assert.equal(removed, Number(cleaned));
});

test('partial CalDAV reports are distinguishable from an empty collection without accepting invalid data', () => {
  const wrap = rows => '<multistatus xmlns="DAV:">' + rows + '</multistatus>';
  const bad = '<response><href>https://unrelated.invalid/x</href></response>';
  const mixed = '<response><href>ok</href><propstat><prop><getetag>ok</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>' +
    '<propstat><prop><displayname>bad</displayname></prop><status>HTTP/1.1 403 Forbidden</status></propstat></response>';
  const report = {};
  assert.deepEqual(parseCalDavMultistatus(wrap(bad), url, false, report), []);
  assert.equal(report.partial, true);
  assert.throws(() => parseCalDavMultistatus(wrap(bad), url, true), CalDavError);
  const [row] = parseCalDavMultistatus(wrap(mixed), url, false, report);
  assert.equal(row.property('DAV:', 'getetag').textContent, 'ok');
  assert.equal(row.property('DAV:', 'displayname'), undefined);
  assert.equal(report.partial, true);
  assert.deepEqual(parseCalDavMultistatus(wrap(''), url, false, report), []);
  assert.equal(report.partial, undefined);
});

for (const method of ['GET', 'REPORT', 'PROPFIND']) test('bounded CalDAV ' + method, async () => {
  const request = { url, calendar: url, depth: 0, method, body: '<propfind/>' };
  const error = new Error('connection lost');
  function read(extra) {
    const client = createDavClient(url, { maxCalendarResponseBytes: 2, fetch: async () => {
      let sent = false;
      const body = new ReadableStream({ pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('α')); return; }
        if (extra === error) return controller.error(error);
        if (extra) controller.enqueue(new Uint8Array(1));
        controller.close();
      } });
      return new Response(body, { status: 503, headers });
    } });
    return method === 'PROPFIND' ? client.calendarTransport(request) : client.eventTransport(request);
  }
  const exact = await read(false);
  assert.equal(exact.text, 'α');
  assert.equal(exact.retryAfter, '60');
  assert.equal(exact.etag, '"v1"');
  await assert.rejects(read(true), e => e instanceof CalendarResponseTooLarge &&
    e.status === 503 && e.etag === '"v1"' && e.retryAfter === '60' && e.limit === 2);
  await assert.rejects(read(error), e => e === error);
});
