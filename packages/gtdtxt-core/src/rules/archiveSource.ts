// SPDX-License-Identifier: MIT
import type { LocatedRecord } from '../models/collection.ts';
import { collectionFiles } from '../models/document.ts';
import { metadataValues } from './relationships.ts';

export function archiveOrigin(row: LocatedRecord) {
  const source = metadataValues(row, 'from');
  if (!source.length) return 'todo.txt';
  const file = source.length === 1 ? collectionFiles.find((file) => file === `${source[0]}.txt`) : undefined;
  return file === 'done.txt' ? undefined : file;
}
