// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDavClient, DavHttpError } from '@plaindo/dav-core';

const collection = 'https://storage.example.test/files/';
const member = new URL('attachment.bin', collection).href;

test('WebDAV verifies Unicode file versions when the server uses lowercase percent escapes', async () => {
  const folder = new URL('Επαφές/', collection);
  const contact = new URL('Δοκιμή-A.vcf', folder);
  const escaped = (path) => path.replace(/%[0-9a-f]{2}/giu, (triplet) => triplet.toLowerCase());
  const entry = (href, type, etag = '') => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>` +
    `<d:resourcetype>${type}</d:resourcetype>${etag}</d:prop><d:status>HTTP/1.1 200 OK</d:status>` +
    '</d:propstat></d:response>';
  let contactHref = escaped(contact.pathname);
  const client = createDavClient(collection, { fetch: async (_url, { method, headers }) => {
    assert.equal(method, 'PROPFIND');
    const root = headers.get('Depth') === '1' ? entry(escaped(folder.pathname), '<d:collection/>') : '';
    const file = entry(contactHref, '', '<d:getetag>"contact-v1"</d:getetag>');
    return new Response(`<d:multistatus xmlns:d="DAV:">${root}${file}</d:multistatus>`, { status: 207 });
  } });

  assert.equal((await client.stat(contact.href)).etag, '"contact-v1"');
  assert.equal((await client.list(folder.href))[0].etag, '"contact-v1"');
  contactHref = contactHref.replace('-A.vcf', '-a.vcf');
  await assert.rejects(client.stat(contact.href), /invalid WebDAV listing/u);
});

test('WebDAV maps top-level listing failures and preserves raw read statuses', async () => {
  for (const status of [401, 403, 404]) {
    const client = createDavClient(collection, {
      fetch: async (url, { method }) => {
        assert.equal(url, method === 'PROPFIND' ? collection : member);
        return new Response(null, { status });
      },
    });

    await assert.rejects(client.list(collection), (error) =>
      error instanceof DavHttpError && error.status === status);
    assert.equal((await client.get(member)).status, status);
    assert.equal((await client.head(member)).status, status);
  }
});

test('WebDAV returns a bodyless 304 with its response headers for conditional reads', async () => {
  const methods = [];
  const client = createDavClient(collection, {
    headers: { 'If-None-Match': '"saved"' },
    fetch: async (url, { method, headers }) => {
      assert.equal(url, member);
      assert.equal(headers.get('If-None-Match'), '"saved"');
      methods.push(method);
      return new Response(null, { status: 304, headers: { ETag: '"saved"' } });
    },
  });

  for (const response of [await client.get(member), await client.head(member)]) {
    assert.equal(response.status, 304);
    assert.equal(response.headers.get('ETag'), '"saved"');
    assert.equal(response.body, null);
  }
  assert.deepEqual(methods, ['GET', 'HEAD']);
});

test('WebDAV preserves the host signal and its reason while a read is pending', async () => {
  const reasons = [
    new DOMException('Fixture cancelled by caller', 'AbortError'),
    new DOMException('Fixture request exceeded its deadline', 'TimeoutError'),
  ];
  for (const reason of reasons) {
    const controller = new AbortController();
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const client = createDavClient(collection, {
      signal: controller.signal,
      fetch: async (_url, { signal }) => {
        assert.equal(signal, controller.signal);
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          markStarted();
        });
      },
    });

    const read = client.get(member);
    const rejected = assert.rejects(read, (error) => error === reason);
    await started;
    controller.abort(reason);
    await rejected;
  }
});

test('WebDAV passes large binary response streams through to the reader', async () => {
  const chunkSize = 64 * 1024;
  const chunkCount = 128;
  let emitted = 0;
  const stream = new ReadableStream({
    pull(controller) {
      const chunk = new Uint8Array(chunkSize).fill(emitted);
      chunk[0] = 0xff;
      controller.enqueue(chunk);
      emitted += 1;
      if (emitted === chunkCount) controller.close();
    },
  }, { highWaterMark: 0 });
  const raw = new Response(stream, {
    headers: {
      'Content-Length': String(chunkSize * chunkCount),
      'Content-Type': 'application/octet-stream',
    },
  });
  const client = createDavClient(collection, { fetch: async () => raw });
  const response = await client.get(member);
  assert.equal(response, raw);
  assert.equal(response.bodyUsed, false);
  assert.equal(emitted, 0);

  let received = 0;
  for await (const chunk of response.body) {
    assert.equal(chunk.byteLength, chunkSize);
    assert.equal(chunk[0], 0xff);
    assert.ok(chunk.subarray(1).every((byte) => byte === received / chunkSize));
    received += chunk.byteLength;
  }
  assert.equal(received, Number(response.headers.get('Content-Length')));
  assert.equal(emitted, chunkCount);
});

test('WebDAV lets the consumer cancel a download after reaching its byte budget', async () => {
  const chunkSize = 64 * 1024;
  const byteBudget = 2 * chunkSize;
  const budgetReached = new Error('Fixture download budget reached');
  let emitted = 0;
  let cancellationReason;
  const stream = new ReadableStream({
    pull(controller) {
      emitted += 1;
      controller.enqueue(new Uint8Array(chunkSize));
    },
    cancel(reason) {
      cancellationReason = reason;
    },
  }, { highWaterMark: 0 });
  const response = new Response(stream);
  const client = createDavClient(collection, { fetch: async () => response });
  const reader = (await client.get(member)).body.getReader();
  let received = 0;
  while (received < byteBudget) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    received += value.byteLength;
  }
  await reader.cancel(budgetReached);
  reader.releaseLock();

  assert.equal(received, byteBudget);
  assert.equal(emitted, 2);
  assert.equal(cancellationReason, budgetReached);
});
