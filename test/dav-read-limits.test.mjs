// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { CalendarResponseTooLarge, createDavClient } from '@plaindo/dav-core';

const calendar = 'https://storage.example.test/calendar/';
const url = calendar + 'note.ics';
const get = { calendar, url, method: 'GET' };
const encode = (text) => new TextEncoder().encode(text);

function chunked(...chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { headers: { ETag: '"read"' } });
}

test('buffered CalDAV GET decodes a UTF-8 character split across chunks', async () => {
  const response = chunked(encode('Caf'), Uint8Array.of(0xc3), Uint8Array.of(0xa9, 0x0a));
  const client = createDavClient(calendar, { fetch: async () => response });
  assert.deepEqual(await client.eventTransport(get), {
    status: 200, text: 'Café\n', etag: '"read"', retryAfter: undefined,
  });
});

test('an unconfigured CalDAV GET accepts chunked text without a Content-Length', async () => {
  const response = chunked(encode('1234'), encode('é78'));
  const client = createDavClient(calendar, { fetch: async () => response });
  assert.equal(response.headers.get('Content-Length'), null);
  assert.equal((await client.eventTransport(get)).text, '1234é78');
});

test('CalDAV GET cancels an oversized chunked body when a byte cap is configured', async () => {
  let cancelled;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encode('1234'));
      controller.enqueue(encode('é'));
    },
    cancel(reason) { cancelled = reason; },
  }));
  const client = createDavClient(calendar, { fetch: async () => response, maxCalendarResponseBytes: 5 });
  await assert.rejects(client.eventTransport(get), CalendarResponseTooLarge);
  assert.ok(cancelled instanceof CalendarResponseTooLarge);
});

test('aborting a buffered CalDAV GET propagates the cancellation to its caller', async () => {
  const abort = new AbortController();
  const cancelled = new Error('Cancelled during the body read');
  let reading;
  const started = new Promise((resolve) => { reading = resolve; });
  const client = createDavClient(calendar, {
    signal: abort.signal,
    fetch: async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        controller.enqueue(encode('partial'));
        reading(signal);
      },
    })),
  });
  const result = client.eventTransport(get);
  assert.equal(await started, abort.signal);
  abort.abort(cancelled);
  await assert.rejects(result, (error) => error === cancelled);
});

test('raw WebDAV GET hands the open stream and response headers to its caller', { timeout: 1000 }, async () => {
  let send;
  let cancellation;
  const stream = new ReadableStream({
    start(controller) { send = controller; },
    cancel(reason) { cancellation = reason; },
  });
  const response = new Response(stream, { status: 206, headers: { 'Content-Range': 'bytes 0-2/9' } });
  const client = createDavClient(calendar, { fetch: async () => response });
  const result = await client.get(url);
  assert.equal(result.body, stream);
  assert.equal(result.status, 206);
  assert.equal(result.headers.get('Content-Range'), 'bytes 0-2/9');
  const reader = result.body.getReader();
  send.enqueue(Uint8Array.of(0, 0xff, 0x80));
  assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(0, 0xff, 0x80) });
  await reader.cancel('preview closed');
  assert.equal(cancellation, 'preview closed');
});
