// SPDX-License-Identifier: MIT
import type { GtdDocument } from '../models/document.ts';

export function serializeDocument(document: GtdDocument): string {
  return document.bom + document.lines.map(({ raw, ending }, index, lines) => {
    // Deleting a record can bring a lone CR next to a blank LF line. Keep two breaks.
    if (!raw && ending === '\n' && lines[index - 1]?.ending === '\r') return '\r\n';
    return raw + ending;
  }).join('');
}
