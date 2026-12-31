// SPDX-License-Identifier: MIT
import type { createDavClient } from './client.ts';
import { isStrongEtag } from './etag.ts';

type Client = ReturnType<typeof createDavClient>;
type Observation =
  | { state: 'matched'; etag: string }
  | { state: 'different' | 'missing' | 'unverified' | 'precondition-failed' };

/** Observes the current representation only. Matching bytes cannot identify the writer. */
export async function verifyDavPut(client: Pick<Client, 'get'>, url: string, expected: Uint8Array,
  outcome: 'unknown' | 412): Promise<Observation> {
  if (outcome === 412) return { state: 'precondition-failed' };
  try {
    const response = await client.get(url);
    const etag = response.headers.get('ETag');
    if (response.status !== 200 || !isStrongEtag(etag)) {
      await response.body?.cancel();
      return { state: response.status === 404 ? 'missing' : 'unverified' };
    }
    const reader = response.body?.getReader();
    let offset = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.some(byte => byte !== expected[offset++])) {
        await reader.cancel();
        return { state: 'different' };
      }
    }
    return offset === expected.length ? { state: 'matched', etag } : { state: 'different' };
  } catch {
    return { state: 'unverified' };
  }
}

type ProbeState = 'compatible' | 'incompatible' | 'refused' | 'inconclusive';

/** Use only in a dedicated writable collection. The probe never retries a write. */
export async function probeDavWrites(client: Pick<Client, 'get' | 'create' | 'update' | 'remove'>, collection: string) {
  const folder = new URL(collection);
  if (folder.search || folder.hash) throw new TypeError('Invalid DAV collection address.');
  if (!folder.pathname.endsWith('/')) folder.pathname += '/';
  const id = crypto.randomUUID();
  const url = new URL('plaindo-check-' + id + '.txt', folder).href;
  const type = 'text/plain; charset=utf-8';
  const [first, second] = [id + 'A', id + 'B'].map(text => new TextEncoder().encode(text));
  let created = false;
  const failure = (code: number) => [401, 403, 405, 501].includes(code) ? 'refused' : 'inconclusive';
  async function status(response: Response) {
    await response.body?.cancel();
    return response.status;
  }
  async function check(): Promise<ProbeState> {
    const creation = await status(await client.create(url, first, type));
    if (creation !== 201) return failure(creation);
    created = true;
    const before = await verifyDavPut(client, url, first, 'unknown');
    if (before.state !== 'matched') return 'inconclusive';
    const update = await status(await client.update(url, second, type, before.etag));
    if (![200, 204].includes(update)) return failure(update);
    const after = await verifyDavPut(client, url, second, 'unknown');
    if (after.state !== 'matched') return 'inconclusive';
    if (before.etag === after.etag) return 'incompatible';
    for (const write of [
      () => client.update(url, first, type, before.etag),
      () => client.create(url, first, type),
    ]) {
      const code = await status(await write());
      if (code >= 200 && code < 300) return 'incompatible';
      if (code !== 412) return failure(code);
      const current = await verifyDavPut(client, url, second, 'unknown');
      if (current.state !== 'matched' || current.etag !== after.etag) return 'inconclusive';
    }
    return 'compatible';
  }
  async function cleanup() {
    // Never delete a replacement, even if a failed probe left a file at this address.
    for (const marker of [second, first]) {
      const current = await verifyDavPut(client, url, marker, 'unknown');
      if (current.state === 'different') continue;
      if (current.state !== 'matched') return current.state === 'missing';
      const code = await status(await client.remove(url, current.etag));
      return [200, 204, 404].includes(code);
    }
    return false;
  }
  const state = await check().catch(() => 'inconclusive' as const);
  const cleaned = created && await cleanup().catch(() => false);
  return { state, url, cleaned };
}
