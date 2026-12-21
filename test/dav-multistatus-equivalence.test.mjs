// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CalDavError, createDavClient, fetchCalendarEvents } from '@plaindo/dav-core';

const endpoint = 'https://multistatus.example.test/dav/';

function fixture(name) {
  return readFile(new URL(`./fixtures/${name}`, import.meta.url));
}

function multistatusClient(body, contentType, method) {
  return createDavClient(endpoint, {
    fetch: async (target, request) => {
      assert.equal(target, endpoint);
      assert.equal(request.method, method);
      assert.equal(request.headers.get('Depth'), '1');
      const headers = contentType ? { 'Content-Type': contentType } : undefined;
      const response = new Response(body, { status: 207, headers });
      assert.equal(response.headers.get('Content-Type'), contentType);
      return response;
    },
  });
}

test('XML listings use successful DAV properties with XML, incorrect, or absent response media types', async () => {
  const body = await fixture('webdav-mixed-propstat.xml');
  for (const contentType of ['application/xml; charset=utf-8', 'text/html', null]) {
    const client = multistatusClient(body, contentType, 'PROPFIND');
    assert.deepEqual(await client.list(endpoint), [
      { url: endpoint + 'note.txt', collection: false, etag: '"v1"' },
    ], `response Content-Type ${contentType}`);
  }
});

test('CalDAV REPORT retains successful events and identifies unreadable members in a mixed response', async () => {
  const body = await fixture('caldav-mixed-report.xml');
  for (const contentType of ['application/xml; charset=utf-8', 'text/html', null]) {
    const client = multistatusClient(body, contentType, 'REPORT');
    const events = await fetchCalendarEvents(client.eventTransport, endpoint);
    assert.equal(events.length, 1, `response Content-Type ${contentType}`);
    const [event] = events;
    assert.equal(event.url, endpoint + 'available.ics');
    assert.equal(event.calendar, endpoint);
    assert.equal(event.etag, '"current"');
    assert.match(event.data, /^SUMMARY:Office & lunch$/mu);
    assert.deepEqual(events.incomplete, [endpoint + 'gone.ics', endpoint + 'private.ics']);
  }
});

test('the Fetch-backed DAV operations reject malformed XML and documents with a DOCTYPE', async () => {
  for (const xml of [
    '<multistatus xmlns="DAV:">',
    '<!DOCTYPE multistatus><multistatus xmlns="DAV:"/>',
  ]) {
    const body = Buffer.from(xml);
    const webdav = multistatusClient(body, null, 'PROPFIND');
    await assert.rejects(webdav.list(endpoint), /invalid WebDAV listing/u);
    const caldav = multistatusClient(body, null, 'REPORT');
    await assert.rejects(fetchCalendarEvents(caldav.eventTransport, endpoint), {
      constructor: CalDavError,
      message: /valid CalDAV discovery data/u,
    });
  }
});
