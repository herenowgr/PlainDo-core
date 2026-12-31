// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDavClient } from '@plaindo/dav-core';

const url = 'https://storage.example.test/lists/todo.txt';
const text = 'Water the seedlings\r\n';
const contentType = 'text/plain; charset=utf-8';

for (const [operation, status, ifMatch, ifNoneMatch] of [
  ['create', 201, null, '*'],
  ['update', 204, '"base"', null],
  ['create', 412, null, '*'],
  ['update', 423, '"base"', null],
]) {
  test(`WebDAV ${operation} preserves its condition and HTTP ${status}`, async () => {
    const calls = [];
    const client = createDavClient(url, {
      fetch: async (target, { method, headers, body }) => {
        calls.push([target, method, headers.get('If-Match'), headers.get('If-None-Match'), headers.get('Content-Type'), body]);
        return new Response(null, { status, headers: status < 300 ? { ETag: '"saved"' } : {} });
      },
    });
    const result = operation === 'create'
      ? await client.create(url, text, contentType)
      : await client.update(url, text, contentType, '"base"');
    assert.deepEqual(calls, [[url, 'PUT', ifMatch, ifNoneMatch, contentType, text]]);
    assert.equal(result.status, status);
    assert.equal(result.headers.get('ETag'), status < 300 ? '"saved"' : null);
  });
}

for (const writer of ['this request', 'another client']) {
  test(`WebDAV leaves a lost reply ambiguous when matching bytes came from ${writer}`, async () => {
    const lostReply = new Error('Connection closed before the reply');
    const calls = [];
    let remote = writer === 'another client' ? text : undefined;
    const client = createDavClient(url, {
      fetch: async (_target, { method, body }) => {
        calls.push(method);
        if (method === 'GET') return new Response(remote, { headers: { ETag: '"saved"' } });
        if (writer === 'this request') remote = body;
        throw lostReply;
      },
    });
    await assert.rejects(client.create(url, text, contentType), (error) => error === lostReply);
    assert.deepEqual(calls, ['PUT']);
    const observed = await client.get(url);
    assert.equal(await observed.text(), text);
    assert.equal(observed.headers.get('ETag'), '"saved"');
    assert.deepEqual(calls, ['PUT', 'GET']);
  });
}
