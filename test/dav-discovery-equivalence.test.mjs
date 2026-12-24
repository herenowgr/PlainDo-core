// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDavClient, discoverCalendars } from '@plaindo/dav-core';

const origin = 'https://calendar.example.test';
const endpoint = origin + '/dav';
const home = origin + '/dav/calendars/';
const endpointResponse = `<?xml version="1.0"?>
<multistatus xmlns="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <response>
    <href>/dav/</href>
    <propstat>
      <prop><cal:calendar-home-set><href>calendars/</href></cal:calendar-home-set></prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
</multistatus>`;
const homeResponse = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <D:response>
    <D:href>personal/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><cal:calendar/></D:resourcetype>
        <D:displayname>Personal</D:displayname>
        <D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;

test('a slashless service URL discovers calendars through its advertised home', async () => {
  const routes = new Map([
    [endpoint, () => new Response(null, { status: 301, headers: { Location: '/dav/' } })],
    [endpoint + '/', () => new Response(endpointResponse, { status: 207 })],
    [home, () => new Response(homeResponse, { status: 207 })],
  ]);
  const requests = [];
  const { calendarTransport } = createDavClient(endpoint, {
    fetch: async (url, init) => {
      requests.push([url, init.method, init.headers.get('Depth'), init.redirect]);
      assert.ok(routes.has(url), `Unexpected URL: ${url}`);
      return routes.get(url)();
    },
  });

  assert.deepEqual(await discoverCalendars(endpoint, calendarTransport), [{
    url: home + 'personal/',
    name: 'Personal',
    visible: true,
    access: 'read-only',
    color: undefined,
  }]);
  assert.deepEqual(requests, [
    [endpoint, 'PROPFIND', '0', 'manual'],
    [endpoint + '/', 'PROPFIND', '0', 'manual'],
    [home, 'PROPFIND', '1', 'manual'],
  ]);
});

test('a calendar discovery redirect to an unapproved origin stops at the original request', async () => {
  const requests = [];
  const { calendarTransport } = createDavClient(endpoint, {
    headers: { Authorization: 'Bearer fixture' },
    fetch: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      requests.push([url, init.headers.get('Authorization')]);
      return new Response(null, {
        status: 301,
        headers: { Location: 'https://other.example.test/dav/' },
      });
    },
  });

  await assert.rejects(discoverCalendars(endpoint, calendarTransport), /allowed origin/u);
  assert.deepEqual(requests, [[endpoint, 'Bearer fixture']]);
});
