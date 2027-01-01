// SPDX-License-Identifier: MIT
import { readRecords } from '../models/collection.ts';
import type { Collection, LocatedRecord } from '../models/collection.ts';
import { archiveOrigin } from '../rules/archiveSource.ts';
import { horizonLevel, indexIdentities, metadataValues, recordKey, validRecordId } from '../rules/relationships.ts';
import { rewriteRecordFields } from './recordDraft.ts';
import { applyChanges } from './collectionEdits.ts';
import type { Changes } from './collectionEdits.ts';
import { currentRecord, projectMembers } from './recordSelection.ts';
import type { Selection } from './recordSelection.ts';

function deletionReferences(records: LocatedRecord[], row: LocatedRecord) {
  const ids = new Set(metadataValues(row, 'id'));
  const actionParent = row.file === 'todo.txt' || (row.file === 'done.txt' && archiveOrigin(row) === 'todo.txt');
  const parentLevel = horizonLevel(row);
  const [id] = ids;
  const areaId = parentLevel === 2 && id && validRecordId(id) && indexIdentities(records).resolve(id) === row ? id : undefined;
  let areaLinks = 0;
  const after: string[] = [];
  const children = new Set<string>();
  for (const item of records) {
    const key = recordKey(item);
    if (key === recordKey(row)) continue;
    if (metadataValues(item, 'after').some((value) => value.split(',').some((id) => ids.has(id)))) after.push(key);
    if (item.record.status !== 'open') continue;
    if (areaId && item.file === 'projects.txt') {
      const areas = metadataValues(item, 'area');
      if (areas.length === 1 && areas[0] === areaId) areaLinks++;
    }
    const parents = metadataValues(item, 'parent');
    if (parents.length !== 1 || !validRecordId(parents[0]) || !ids.has(parents[0])) continue;
    const childLevel = horizonLevel(item);
    if ((actionParent && item.file === 'todo.txt') ||
      (parentLevel !== undefined && childLevel !== undefined && childLevel < parentLevel)) children.add(key);
  }
  if ((after.length || children.size) && indexIdentities(records).issue(row)) {
    throw new Error('Resolve the ambiguous ID before deleting a referenced item.');
  }
  return { ids, after, children, areaLinks };
}

export function deletionImpact(collection: Collection, selection: Selection) {
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  if (row.file !== 'done.txt' && row.record.status !== 'open') throw new Error('Archive this closed item before deleting it.');
  const { after, children, areaLinks } = deletionReferences(records, row);
  const projectLinks = row.file === 'projects.txt' ? projectMembers(records, row).members.length : 0;
  return { prerequisites: after.length, children: children.size, projectLinks, ...(areaLinks && { areaLinks }) };
}

export function deleteRecord(collection: Collection, selection: Selection, removeReferences = false): Collection {
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  if (row.file !== 'done.txt' && row.record.status !== 'open') throw new Error('Archive this closed item before deleting it.');
  const { ids, after, children, areaLinks } = deletionReferences(records, row);
  const project = row.file === 'projects.txt' ? projectMembers(records, row) : undefined;
  const tag = project?.tag;
  if (areaLinks && !removeReferences) {
    throw new Error('Confirm deleting this area and disconnecting its projects. Their stored area fields will be kept.');
  }
  if ((after.length || children.size || project?.members.length) && !removeReferences) {
    throw new Error('Confirm deleting the item and removing its links.');
  }
  const projectLinks = new Set(project?.members.map(recordKey));
  const affected = new Set([...after, ...children, ...projectLinks]);
  const changes: Changes = new Map([[recordKey(row), null]]);
  for (const item of records) {
    const key = recordKey(item);
    if (!affected.has(key)) continue;
    const updated = rewriteRecordFields(item.raw, (token) => {
      if (children.has(key) && token.startsWith('parent:') && ids.has(token.slice(7))) return null;
      if (token.startsWith('after:')) {
        const references = token.slice(6).split(',');
        if (!references.some((id) => ids.has(id))) return token;
        const remaining = references.filter((id) => !ids.has(id));
        return remaining.length ? `after:${remaining.join(',')}` : null;
      }
      if (projectLinks.has(key) && token === `+${tag}`) return null;
      return token;
    });
    changes.set(key, updated);
  }
  return applyChanges(collection, changes);
}
