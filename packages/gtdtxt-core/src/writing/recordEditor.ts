// SPDX-License-Identifier: MIT
import { isCalendarDate, readRecords } from '../models/collection.ts';
import type { Collection, LocatedRecord } from '../models/collection.ts';
import { attachmentPath, externalLocation, fileLinkForPath } from '../models/attachments.ts';
import { collectionFiles, listNames } from '../models/document.ts';
import type { CollectionFile, GtdRecord, Metadata } from '../models/document.ts';
import { parseDocument, parseRecord } from '../parser/parseDocument.ts';
import { metadataToken } from '../parser/tokens.ts';
import { serializeDocument } from '../serializer/serializeDocument.ts';
import { analyzeRelationships, horizonLevel, indexIdentities, locateSelection, newRecordId, recordKey, validNewRecordId, validRecordId } from '../rules/relationships.ts';
import { parseRecurrence } from '../rules/recurrence.ts';
import { appendLine, applyChanges } from './collectionEdits.ts';
import { FieldError, rewriteRecordFields, sameItems, values } from './recordDraft.ts';
import type { Field } from './recordDraft.ts';

export type EditableFile = Exclude<CollectionFile, 'done.txt'>;
export const editableFiles = collectionFiles.filter((file) => file !== 'done.txt');

export function canMoveRecordTo(source: CollectionFile, destination: EditableFile): boolean {
  if (source === 'projects.txt') return destination === 'somedaymaybe.txt';
  return source !== destination &&
    (destination !== 'projects.txt' || (source !== 'todo.txt' && source !== 'waitingfor.txt'));
}

export { listNames };
export { draftActionContexts, draftRecordLine, FieldError, fieldValue, projectSuggestion } from './recordDraft.ts';

export type { Fields } from './recordDraft.ts';
type Source = Pick<LocatedRecord, 'file' | 'line' | 'raw'>;
type RelationshipTarget = Source | { id: string };
export interface RelationshipDraft {
  parent?: RelationshipTarget | null;
  after?: readonly RelationshipTarget[];
  area?: RelationshipTarget | null;
}

const links = ['url', 'file'] as const;
export const editableFields: Record<EditableFile, readonly Field[]> = {
  'inbox.txt': [],
  'todo.txt': ['projects', 'contexts', 'priority', 't', 'due', 'est', 'rec', ...links],
  'projects.txt': ['projects', 'file'],
  'waitingfor.txt': ['who', 'projects', 'due'],
  'somedaymaybe.txt': ['projects', 'contexts', ...links],
  'ticklers.txt': ['t'],
  'reference.txt': links,
  'horizons.txt': ['h'],
};

const restrictedKeys: Readonly<Record<string, readonly EditableFile[]>> = {
  parent: ['todo.txt', 'horizons.txt'],
  after: ['todo.txt', 'projects.txt'],
  area: ['projects.txt'],
  t: ['todo.txt', 'ticklers.txt'],
  due: ['todo.txt', 'waitingfor.txt'],
  est: ['todo.txt'],
  rec: ['todo.txt'],
  who: ['waitingfor.txt'],
  h: ['horizons.txt'],
  from: [],
  status: [],
};

function referencedIds(record: GtdRecord | null): string[] {
  return [...values(record, 'after').flatMap((value) => value.split(',')), ...values(record, 'parent'), ...values(record, 'area')];
}

export function incompatibleFields(record: GtdRecord | null, destination: EditableFile): Metadata[] {
  return record?.metadata.filter(({ key }) =>
    Object.hasOwn(restrictedKeys, key) && !restrictedKeys[key].includes(destination),
  ) ?? [];
}

function updateLine(text: string, index: number, raw: string): string {
  const document = parseDocument(text);
  document.lines[index] = { ...document.lines[index], raw };
  return serializeDocument(document);
}

function validateFields(record: GtdRecord, destination: EditableFile, previous: GtdRecord | null, moving: boolean) {
  for (const field of ['t', 'due', 'h', 'est', 'rec', 'who'] as const) {
    const entries = values(record, field);
    const changed = entries[0] !== values(previous, field)[0];
    if (!changed && previous && !moving) continue;
    // Only the first occurrence counts; later copies stay in the line untouched.
    const [value] = entries;
    if ((destination === 'ticklers.txt' && field === 't' || destination === 'horizons.txt' && field === 'h') && !value) {
      throw new FieldError(field, field === 't' ? 'Enter a reminder date.' : 'Select a horizon.');
    }
    if (!value) continue;
    if ((field === 't' || field === 'due') && !isCalendarDate(value)) throw new FieldError(field, `Enter a valid ${field === 't' ? 'start' : 'due'} date.`);
    if (field === 'h' && !/^[2-5]$/u.test(value)) throw new FieldError('h', 'Select a horizon from 2 to 5.');
    if (field === 'est' && !/^0*[1-9]\d*[mh]$/u.test(value)) throw new FieldError('est', 'Enter an estimate such as 30m or 2h.');
    if (field === 'rec' && !parseRecurrence(value)) throw new FieldError('rec', 'Enter a repeat interval such as 1w or +1m.');
  }
  const recurrence = values(record, 'rec')[0];
  if (recurrence?.startsWith('+') && !values(record, 't').length && !values(record, 'due').length &&
      (moving || recurrence !== values(previous, 'rec')[0] || values(previous, 't').length || values(previous, 'due').length)) {
    throw new FieldError('rec', 'Scheduled repetition requires a start or due date.');
  }
}

function validateRelationships(
  record: GtdRecord,
  previous: GtdRecord | null,
  destination: EditableFile,
  others: LocatedRecord[],
) {
  const ownIds = new Set(values(record, 'id'));
  const identities = indexIdentities(others);
  for (const key of ['parent', 'after', 'area'] as const) {
    const changed = values(record, key);
    const old = values(previous, key);
    if (sameItems(changed, old)) continue;
    if (changed.length > 1) throw new FieldError(key, `The ${key}: field accepts one entry.`);
    const targets = changed.flatMap((entry) => key === 'after' ? entry.split(',') : [entry]);
    if (key === 'after' && targets.some((id) => !validRecordId(id))) {
      throw new FieldError(key, 'Choose prerequisites with valid record IDs.');
    }
    const oldIds = new Set(old.flatMap((entry) => key === 'after' ? entry.split(',') : [entry]));
    for (const id of targets) {
      if (ownIds.has(id)) throw new FieldError(key, `The ${key}: relationship would create a cycle.`);
      if (oldIds.has(id)) continue;
      if (!validRecordId(id)) throw new FieldError(key, `Choose a valid record ID for ${key}:.`);
      const match = id && identities.resolve(id);
      if (!match) throw new FieldError(key, `Choose an existing, unique ${key === 'parent' ? 'parent' : 'prerequisite'} ID.`);
      if (key === 'area' && (destination !== 'projects.txt' || horizonLevel(match) !== 2)) {
        throw new FieldError(key, 'Choose an area of focus at horizon 2.');
      }
      if (key === 'parent') {
        if (destination === 'horizons.txt') {
          const current = horizonLevel({ file: destination, record });
          const target = horizonLevel(match);
          if (!current || !target || target <= current) throw new FieldError(key, 'Choose a higher horizon as the parent.');
        } else if (destination !== 'todo.txt' || match.file !== 'todo.txt' || match.record.status !== 'open') {
          throw new FieldError(key, 'Choose an open action as the parent.');
        }
      }
      if (key === 'after' && match.record.status !== 'completed' &&
        match.file !== 'todo.txt' && match.file !== 'projects.txt' && match.file !== 'waitingfor.txt' && match.file !== 'done.txt') {
        throw new FieldError(key, 'Choose an action, project or waiting item as the prerequisite.');
      }
    }
  }
}

function replaceMetadata(raw: string, key: 'after' | 'parent' | 'area', value: string): string {
  const token = value ? `${key}:${value}` : '';
  let replaced = false;
  const updated = rewriteRecordFields(raw, (field) => {
    if (metadataToken(field)?.key !== key) return field;
    if (replaced || !token) return null;
    replaced = true;
    return token;
  });
  return token && !replaced ? withToken(updated, token) : updated;
}

function withToken(raw: string, token: string): string {
  const content = raw.trimEnd();
  // Appending a space to a literal x would turn it into the completion marker.
  if (content === 'x' && !raw.startsWith('x ')) return `${token} ${raw}`;
  return `${content}${content ? ' ' : ''}${token}${raw.slice(content.length)}`;
}

/** Removes selected zero-based `path:` occurrences and appends encoded values. */
export function editExternalLocations(raw: string, removed: readonly number[], added: readonly string[]): string {
  if (/[\r\n\u2028\u2029]/u.test(raw)) throw new Error('Edit one GTD.txt record at a time.');
  if (added.some((value) => /\s/u.test(value) || externalLocation(value) === undefined)) {
    throw new Error('Use an encoded absolute path when adding an external link.');
  }
  const removedOccurrences = new Set(removed);
  let index = 0;
  const updated = removedOccurrences.size ? rewriteRecordFields(raw, (token) =>
    metadataToken(token)?.key === 'path' && removedOccurrences.has(index++) ? null : token,
  ) : raw;
  if (!added.length) return updated;
  const links = added.map((value) => `path:${value}`).join(' ');
  return withToken(updated, links);
}

export function changeRecordFileLink(raw: string, path: string, action: 'link' | 'unlink'): string {
  const encoded = fileLinkForPath(path);
  if (!encoded) throw new FieldError('file', 'Use a valid collection-relative file path.');

  let found = false;
  const withoutLink = rewriteRecordFields(raw, (token) => {
    const metadata = metadataToken(token);
    if (found || metadata?.key !== 'file' || attachmentPath(metadata.value) !== path) return token;
    found = true;
    return action === 'unlink' ? null : token;
  });
  return action === 'link' && !found ? withToken(raw, `file:${encoded}`) : withoutLink;
}

function allocateLinks(
  collection: Collection,
  raw: string,
  source: Source | undefined,
  destination: EditableFile,
  links: RelationshipDraft,
) {
  const records = readRecords(collection);
  const byKey = new Map(records.map((row) => [recordKey(row), row]));
  const identities = indexIdentities(records);
  const draft = parseRecord(raw, destination);
  const explicitIds = new Set([...values(draft, 'id'), ...referencedIds(draft)]);
  for (const target of [links.parent, links.area, ...links.after ?? []]) {
    if (target && 'id' in target) explicitIds.add(target.id);
  }
  const allocated = new Map<string, string>();
  const next = { ...collection };

  function targetId(target: RelationshipTarget, key: 'parent' | 'after' | 'area') {
    if ('id' in target) return target.id;
    const identity = recordKey(target);
    if (source && recordKey(source) === identity) throw new FieldError(key, 'An item cannot refer to itself.');
    const row = byKey.get(identity);
    if (!row || row.raw !== target.raw) throw new FieldError(key, 'A related item has changed. Reopen this editor.');
    if (key === 'parent' && destination === 'todo.txt' && (row.file !== 'todo.txt' || row.record.status !== 'open')) {
      throw new FieldError(key, 'Choose an open action as the parent.');
    }
    if ((key === 'area' || (key === 'parent' && destination === 'horizons.txt')) && row.file !== 'horizons.txt') {
      throw new FieldError(key, 'Choose a record from Horizons.');
    }
    if (key === 'after' && row.file !== 'todo.txt' && row.file !== 'projects.txt' && row.file !== 'waitingfor.txt') {
      throw new FieldError(key, 'Choose an action, project or waiting item as the prerequisite.');
    }
    if (identities.issue(row)) throw new FieldError(key, identities.issue(row) ?? '');
    const [existingId] = values(row.record, 'id');
    if (existingId) return existingId;
    const assigned = allocated.get(identity);
    if (assigned) return assigned;
    const id = newRecordId((candidate) => identities.isReserved(candidate) || explicitIds.has(candidate), row.file);
    allocated.set(identity, id);
    explicitIds.add(id);
    next[row.file] = updateLine(next[row.file], row.line, withToken(row.raw, `id:${id}`));
    return id;
  }

  if (links.parent !== undefined) raw = replaceMetadata(raw, 'parent', links.parent ? targetId(links.parent, 'parent') : '');
  if (links.area !== undefined) raw = replaceMetadata(raw, 'area', links.area ? targetId(links.area, 'area') : '');
  if (links.after !== undefined) {
    const ids = [...new Set(links.after.map((target) => targetId(target, 'after')))];
    raw = replaceMetadata(raw, 'after', ids.join(','));
  }
  return { collection: next, raw };
}

/** A sync may have moved the record to another line while the editor was open. */
function relocateSource(collection: Collection, source: Source): Source {
  const located = locateSelection(readRecords(collection), source);
  if (!located) {
    throw new Error('This item has changed on another device. Your changes are still in the editor; reopen the item to see the new version.');
  }
  return { file: located.file, line: located.line, raw: located.raw };
}

function validateRecordIdentity(record: GtdRecord, previous: GtdRecord | null, destination: CollectionFile,
  others: readonly LocatedRecord[], movingFrom?: CollectionFile) {
  const ids = values(record, 'id');
  const oldIds = values(previous, 'id');
  if (ids.join('\n') !== oldIds.join('\n')) {
    const identities = indexIdentities(others);
    for (const oldId of oldIds) {
      if (ids.includes(oldId) || identities.has(oldId)) continue;
      if (oldIds.length === 1 || identities.isReserved(oldId) || referencedIds(record).includes(oldId)) {
        throw new Error('Keep the existing record ID.');
      }
    }
    if (ids.length !== 1 || identities.has(ids[0])) throw new Error('Use one unique record ID.');
    const [id] = ids;
    if (!oldIds.includes(id)) {
      if (!validNewRecordId(id, destination)) throw new Error('Use a valid ID prefix for this list followed by digits.');
      if (identities.isReserved(id) || referencedIds(previous).includes(id) || referencedIds(record).includes(id)) {
        throw new Error('Choose an ID that no record still refers to.');
      }
    }
  }
  if (movingFrom === 'todo.txt' && ids.some((id) => validRecordId(id) &&
    others.some((row) => row.file === 'todo.txt' && row.record.status === 'open' && values(row.record, 'parent').includes(id)),
  )) throw new Error('Resolve the open subtask relationships before moving this action.');
}

function renameOpenProjectReferences(next: Collection, source: Source | undefined, oldTag: string, tag: string) {
  for (const file of editableFiles) {
    const document = parseDocument(next[file]);
    let changed = false;
    document.lines = document.lines.map((line, index) => {
      if (file === source?.file && index === source.line) return line;
      if (line.record?.status !== 'open' || !line.record.projects.includes(oldTag) ||
        (file === 'todo.txt' && line.record.projects.length !== 1)) return line;
      const updated = line.raw.replace(/\S+/gu, (token) => token === `+${oldTag}` ? `+${tag}` : token);
      changed = true;
      return { ...line, raw: updated };
    });
    if (changed) next[file] = serializeDocument(document);
  }
}

function validateSavedRelationships(next: Collection, destination: EditableFile, source: Source | undefined,
  record: GtdRecord, previous: GtdRecord | null, moving: boolean) {
  if (destination !== 'todo.txt' && destination !== 'projects.txt') return;
  const relationshipChanged = moving || !previous || ['parent', 'after', 'id'].some((key) =>
    values(record, key).join('\n') !== values(previous, key).join('\n'),
  ) || record.projects.join('\n') !== previous.projects.join('\n');
  if (!relationshipChanged) return;

  const line = source && !moving ? source.line : parseDocument(next[destination]).lines.length - 1;
  const savedKey = recordKey({ file: destination, line });
  const graph = analyzeRelationships(readRecords(next));
  if (graph.parentCycles.has(savedKey)) throw new FieldError('parent', 'This relationship would create a cycle.');
  if (graph.dependencyCycles.has(savedKey)) throw new FieldError('after', 'This relationship would create a cycle.');
}

export function saveRecord(collection: Collection, options: {
  destination: EditableFile;
  raw: string;
  source?: Source;
  removeIncompatible?: boolean;
  links?: RelationshipDraft;
  newProjects?: readonly string[];
}): Collection {
  const { destination } = options;
  let { raw } = options;
  const source = options.source && relocateSource(collection, options.source);
  const sourceLine = source && parseDocument(collection[source.file], source.file).lines[source.line];
  if (source && (source.file === 'done.txt' || sourceLine?.raw !== source.raw || sourceLine.record?.status !== 'open')) {
    throw new Error('This item has changed. Reopen it from the list.');
  }
  const previous = sourceLine?.record ?? null;
  const moving = !!source && source.file !== destination;
  if (moving && !canMoveRecordTo(source.file, destination)) {
    if (source.file === 'projects.txt') throw new Error('Move the project to Someday / Maybe to defer it, or complete or cancel it to archive it.');
    throw new Error('Use the Projects field to link this item to a project.');
  }
  const taskProjects = parseRecord(raw)?.projects ?? [];
  for (const project of options.newProjects ?? []) {
    const tag = parseRecord(project)?.projects[0];
    if (tag && taskProjects.includes(tag)) collection = saveRecord(collection, { destination: 'projects.txt', raw: project });
  }
  if (options.links && (options.links.parent !== undefined || options.links.after !== undefined || options.links.area !== undefined)) {
    const linked = allocateLinks(collection, raw, source, destination, options.links);
    collection = linked.collection;
    raw = linked.raw;
  }

  const destinationText = collection[destination];
  const startsFileWithoutBom = source && !moving
    ? source.line === 0 && !destinationText.startsWith('\uFEFF')
    : destinationText === '';
  function readOpenDraft() {
    // At the start of an unmarked file a leading FEFF would be read as a BOM.
    if (startsFileWithoutBom) raw = raw.replace(/^\uFEFF+/u, '');
    const parsed = parseRecord(raw, destination);
    if (/[\r\n]/u.test(raw) || parsed?.status !== 'open' || !parsed.description) {
      throw new FieldError('description', 'Enter an open record with a description on one line.');
    }
    return parsed;
  }

  let record = readOpenDraft();
  const unsupported = incompatibleFields(record, destination).filter(({ key, value }) =>
    moving || !values(previous, key).includes(value),
  );
  if (unsupported.length) {
    if (!moving || !options.removeIncompatible) {
      throw new Error(`Confirm removal of fields that ${listNames[destination]} does not support.`);
    }
    const fields = new Set(unsupported.map(({ key, value }) => `${key}:${value}`));
    raw = rewriteRecordFields(raw, (token) => fields.has(token) ? null : token);
    record = readOpenDraft();
  }
  const invalidDate = record.invalidLeadingDates?.creationDate;
  const previousInvalidDate = previous?.invalidLeadingDates?.creationDate;
  if (moving && (record.creationDate !== previous?.creationDate || invalidDate !== previousInvalidDate)) {
    throw new Error('Keep the original creation date when moving an item.');
  }
  if (invalidDate && invalidDate !== previousInvalidDate) {
    throw new Error(`The creation date ${invalidDate} does not exist.`);
  }
  const records = readRecords(collection);
  const others = records.filter(({ file, line }) => !source || source.file !== file || source.line !== line);
  validateRecordIdentity(record, previous, destination, others, moving ? source.file : undefined);
  validateFields(record, destination, previous, moving);
  validateRelationships(record, previous, destination, others);
  if (destination === 'todo.txt' && record.projects.length > 1 &&
    (moving || !sameItems(record.projects, previous?.projects ?? []))) {
    throw new FieldError('projects', 'Choose at most one project for this action.');
  }
  const tag = record.projects[0];
  if (destination === 'projects.txt' && !tag) throw new FieldError('projects', 'Enter a project tag.');
  if (destination === 'projects.txt' && record.projects.length !== 1) throw new FieldError('projects', 'Enter exactly one project tag.');
  const oldTag = source?.file === 'projects.txt' && destination === 'projects.txt' ? previous?.projects[0] : undefined;
  if (destination === 'projects.txt' && tag !== oldTag && others.some((row) =>
    row.file === 'projects.txt' && row.record.status === 'open' && row.record.projects[0] === tag,
  )) throw new FieldError('projects', 'Choose a project tag that is not already in use.');

  const next = source && moving ? applyChanges(collection, new Map([[recordKey(source), null]])) : { ...collection };
  if (source && !moving) next[source.file] = updateLine(collection[source.file], source.line, raw);
  else next[destination] = appendLine(collection[destination], raw);
  if (oldTag && oldTag !== tag) {
    const shared = others.some((row) =>
      row.file === 'projects.txt' && row.record.status === 'open' && row.record.projects.includes(oldTag));
    if (!shared && previous?.projects.length === 1) renameOpenProjectReferences(next, source, oldTag, tag);
  }
  validateSavedRelationships(next, destination, source, record, previous, moving);
  return next;
}
