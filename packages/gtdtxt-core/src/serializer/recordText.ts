// SPDX-License-Identifier: MIT
import { metadataToken } from '../parser/tokens.ts';
import type { GtdRecord } from '../models/document.ts';

export const archiveFields = new Set(['status', 'from']);

export function rewriteTokens(raw: string, change: (token: string) => string | null): string {
  const result = raw.replace(/(\s*)(\S+)/gu, (match, spaces: string, token: string) => {
    const updated = change(token);
    return updated === token ? match : updated === null ? '' : spaces + updated;
  });
  // Keep the first separator after x. A space marks completion, a tab is literal text.
  if (raw.startsWith('x ') && /^x(?:\s|$)/u.test(result) && !result.startsWith('x ')) return 'x ' + result.slice(1);
  if (!raw.startsWith('x ') && result.startsWith('x ')) return 'x\t' + result.slice(2);
  return result;
}

export function omitMetadata(raw: string, fields: ReadonlySet<string>): string {
  return rewriteTokens(raw, (token) => {
    const metadata = metadataToken(token);
    return metadata && fields.has(metadata.key) ? null : token;
  });
}

export function stripPrefix(raw: string, prefix: readonly (string | undefined)[]): string {
  let rest = raw.trimStart();
  for (const token of prefix) {
    if (token) rest = rest.slice(token.length).trimStart();
  }
  return rest;
}

export function recordBody(raw: string, record: GtdRecord): string {
  return stripPrefix(raw, [
    record.status === 'open' ? undefined : 'x',
    record.priority && `(${record.priority})`,
    record.closureDate ?? record.invalidLeadingDates?.closureDate,
    record.creationDate ?? record.invalidLeadingDates?.creationDate,
  ]);
}
