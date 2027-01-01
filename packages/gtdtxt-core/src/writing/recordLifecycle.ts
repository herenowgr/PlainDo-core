// SPDX-License-Identifier: MIT
import { isCalendarDate, readRecords } from '../models/collection.ts';
import type { Collection, LocatedRecord } from '../models/collection.ts';
import type { CollectionFile } from '../models/document.ts';
import { parseDocument, parseRecord } from '../parser/parseDocument.ts';
import { analyzeRelationships, indexIdentities, metadataValues, recordKey, validRecordId } from '../rules/relationships.ts';
import { dependencyRules } from '../rules/nextActions.ts';
import type { AvailabilityOptions } from '../rules/nextActions.ts';
import { metadataToken } from '../parser/tokens.ts';
import { archiveOrigin } from '../rules/archiveSource.ts';
import { archiveFields, omitMetadata, recordBody } from '../serializer/recordText.ts';
import { appendLine, appendLines, applyChanges } from './collectionEdits.ts';
import type { Changes } from './collectionEdits.ts';
import { FieldError, rewriteRecordFields } from './recordDraft.ts';
import { recurrenceIssue, recurrenceProblem, repeatAction, unchangedSuccessor } from './recurringActions.ts';
import type { OccurrenceProof, RecurrenceChoice } from './recurringActions.ts';

import { currentRecord, projectMembers } from './recordSelection.ts';
import type { Selection } from './recordSelection.ts';

export { deleteRecord, deletionImpact } from './recordDeletion.ts';
export { archiveOrigin } from '../rules/archiveSource.ts';
type Outcome = 'completed' | 'cancelled';
export type DescendantChoice = 'complete' | 'cancel';
const closable = new Set<CollectionFile>(['todo.txt', 'projects.txt', 'waitingfor.txt']);

function archiveLine(row: LocatedRecord, outcome: Outcome, date: string, includeOrigin = true): string {
  const { creationDate, priority } = row.record;
  const body = recordBody(row.raw, row.record);
  const raw = [
    'x', priority && `(${priority})`, date, creationDate ?? row.record.invalidLeadingDates?.creationDate,
    omitMetadata(body, archiveFields).trim(),
    outcome === 'cancelled' && 'status:cancelled',
    includeOrigin && row.file !== 'todo.txt' && `from:${row.file.slice(0, -4)}`,
  ].filter(Boolean).join(' ');
  if (parseRecord(raw, row.file)?.description !== row.record.description) {
    throw new FieldError('description', 'Closing this item would change its description. Edit the line first.');
  }
  return raw;
}

function openDescendants(records: LocatedRecord[], root: LocatedRecord): LocatedRecord[] {
  if (root.file !== 'todo.txt') return [];
  const identities = indexIdentities(records);
  const byParent = new Map<string, LocatedRecord[]>();
  for (const row of records) {
    if (row.file !== 'todo.txt' || row.record.status !== 'open') continue;
    const parents = metadataValues(row, 'parent');
    const [id] = parents;
    if (parents.length !== 1 || !validRecordId(id)) continue;
    const children = byParent.get(id) ?? [];
    children.push(row);
    byParent.set(id, children);
  }
  const pending = [root];
  const visited = new Set([recordKey(root)]);
  const result: LocatedRecord[] = [];
  for (const parent of pending) {
    for (const id of metadataValues(parent, 'id')) {
      const children = byParent.get(id) ?? [];
      if (children.length && identities.issue(parent)) throw new Error('Resolve the ambiguous parent ID first.');
      for (const child of children) {
        const key = recordKey(child);
        if (visited.has(key)) {
          throw new Error('Resolve the invalid subtask links first.');
        }
        visited.add(key);
        pending.push(child);
        result.push(child);
      }
    }
  }
  return result;
}

/** Open records outside the closing set that wait for one of its records through after:. */
function openDependents(records: LocatedRecord[], closing: LocatedRecord[]) {
  const keys = new Set(closing.map(recordKey));
  const ids = new Set(closing.flatMap((row) => metadataValues(row, 'id')));
  return records.filter((row) => row.record.status === 'open' && row.file !== 'done.txt' && !keys.has(recordKey(row)) &&
    metadataValues(row, 'after').some((value) => value.split(',').some((id) => ids.has(id)))).length;
}

export function closureImpact(collection: Collection, selection: Selection, completedOn?: string, availability?: AvailabilityOptions) {
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  if (row.record.status !== 'open' || !closable.has(row.file)) throw new Error('This item cannot be closed.');
  const descendants = openDescendants(records, row);
  const completionBlock = descendants.length ? dependencyRules(records, availability).completionBlock : undefined;
  const blockedDescendant = descendants.map((child) => {
    const reason = completionBlock?.(child);
    return reason ? `${child.record.description || child.raw} · ${reason}` : undefined;
  }).find(Boolean);
  const recurrence = recurrenceImpact(row, completedOn);
  const descendantRecurrence = completedOn ? descendants.flatMap((child) => {
    const impact = recurrenceImpact(child, completedOn);
    return impact.recurrenceChoices || impact.recurrenceWarning ? [{
      line: child.line, raw: child.raw, title: child.record.description || child.raw, ...impact,
    }] : [];
  }) : [];
  return {
    descendants: descendants.length,
    dependents: openDependents(records, [row, ...descendants]),
    exclusive: row.file === 'projects.txt' ? projectMembers(records, row).exclusive.length : 0,
    members: row.file === 'projects.txt' ? projectMembers(records, row).members.length : 0,
    blockedDescendant,
    ...recurrence,
    ...(descendantRecurrence.length ? { descendantRecurrence } : {}),
  };
}

function recurrenceImpact(row: LocatedRecord, completedOn?: string) {
  const rules = metadataValues(row, 'rec');
  const projects = row.record.projects;
  const recurrenceChoices = completedOn && row.file === 'todo.txt' && rules.length &&
    (rules.length > 1 || (projects.length > 1 && !recurrenceProblem(row, completedOn)))
    ? {
      rules: [...new Set(rules)].map((value) => ({ value, warning: recurrenceProblem(row, completedOn, value)?.message })),
      chooseRule: rules.length > 1,
      projects: projects.length > 1 ? projects : [],
    } : undefined;
  return { recurrenceChoices, recurrenceWarning: recurrenceChoices ? undefined : recurrenceIssue(row, completedOn) };
}

type CloseOptions = AvailabilityOptions & {
  outcome: Outcome;
  date: string;
  descendants?: DescendantChoice;
  cancelExclusive?: boolean;
  recurrence?: RecurrenceChoice;
  descendantRecurrence?: Readonly<Record<number, RecurrenceChoice>>;
};

export function closeRecord(collection: Collection, selection: Selection, options: CloseOptions): Collection {
  return closeRecordChange(collection, selection, options).collection;
}

function appendClosureLines(text: string, original: string, lines: readonly string[], inheritMixedEnding: boolean): string {
  if (!lines.length || /[\r\n]/u.test(text)) return appendLines(text, lines);
  // Closing the last record can remove the very line that carried the list's ending style.
  const document = parseDocument(original);
  const ending = document.lines.find((line) => line.ending)?.ending;
  // Successors keep their default formatting when the removed lines had mixed endings.
  if (!ending || (!inheritMixedEnding && document.lines.some((line) => line.ending && line.ending !== ending))) {
    return appendLines(text, lines);
  }
  const separator = text.length > document.bom.length ? ending : '';
  return text + separator + lines.join(ending) + (document.lines.at(-1)?.ending ? ending : '');
}

export function closeRecordChange(collection: Collection, selection: Selection,
  options: CloseOptions & { archiveCompleted?: boolean }): {
  collection: Collection; proof?: OccurrenceProof; nextOccurrences?: string[];
} {
  const { outcome, date } = options;
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  if (row.record.status !== 'open' || !closable.has(row.file)) throw new Error('This item cannot be closed.');
  if (!isCalendarDate(date)) throw new Error('Enter a valid closure date.');
  const descendants = openDescendants(records, row);
  const choice = options.descendants;
  if (descendants.length && (!choice || (outcome === 'cancelled' && choice !== 'cancel'))) {
    throw new Error('Choose how to close the open subtasks first.');
  }
  const closing = new Map<string, { row: LocatedRecord; outcome: Outcome }>();
  closing.set(recordKey(row), { row, outcome });
  for (const child of descendants) {
    closing.set(recordKey(child), { row: child, outcome: choice === 'complete' ? 'completed' : 'cancelled' });
  }
  const changes: Changes = new Map();
  if (row.file === 'projects.txt') {
    const { members, exclusive } = projectMembers(records, row);
    const cancelling = new Set(options.cancelExclusive ? exclusive.map(recordKey) : []);
    for (const member of members) {
      if (cancelling.has(recordKey(member))) {
        if (openDescendants(records, member).some((child) => !cancelling.has(recordKey(child)))) {
          throw new Error('Resolve subtasks outside this project before cancelling project-only items.');
        }
        closing.set(recordKey(member), { row: member, outcome: 'cancelled' });
      }
      // Other open records keep their +tag: it stays valid after the project
      // closes, and the lists show it as a closed project for review.
    }
  }

  const archived: string[] = [];
  const retained: string[] = [];
  const nextOccurrences: string[] = [];
  const successorIds = new Set<string>();
  let rootSuccessor: string | undefined;
  const completionBlock = outcome === 'completed' ? dependencyRules(records, options).completionBlock : undefined;
  for (const entry of closing.values()) {
    if (entry.outcome === 'completed') {
      const reason = completionBlock?.(entry.row);
      if (reason) throw new Error(`${entry.row.record.description || entry.row.raw}: ${reason}`);
      const recurrence = entry.row === row ? options.recurrence : options.descendantRecurrence?.[entry.row.line];
      const successor = repeatAction(entry.row, records, date, recurrence, successorIds);
      if (successor) {
        nextOccurrences.push(successor);
        if (entry.row === row) rootSuccessor = successor;
      }
    }
    changes.set(recordKey(entry.row), null);
    const keep = options.archiveCompleted === false && entry.outcome === 'completed';
    const raw = archiveLine(entry.row, entry.outcome, date, !keep);
    if (keep) retained.push(raw);
    else archived.push(raw);
  }
  const next = applyChanges(collection, changes);
  next['done.txt'] = appendLines(next['done.txt'], archived);
  const firstLine = nextOccurrences.length ? parseDocument(next['todo.txt']).lines.length : 0;
  next['todo.txt'] = appendClosureLines(next['todo.txt'], collection['todo.txt'], nextOccurrences, false);
  next[row.file] = appendClosureLines(next[row.file], collection[row.file], retained, true);
  if (!nextOccurrences.length) return { collection: next };
  const graph = analyzeRelationships(readRecords(next));
  for (let offset = 0; offset < nextOccurrences.length; offset += 1) {
    const key = recordKey({ file: 'todo.txt', line: firstLine + offset });
    if (graph.parentCycles.has(key) || graph.dependencyCycles.has(key)) {
      throw new Error('Resolve the circular relationship before repeating this action.');
    }
  }
  const proof = rootSuccessor ? { archived: archiveLine(row, outcome, date), next: [rootSuccessor] } : undefined;
  return { collection: next, proof, nextOccurrences };
}

/**
 * Moves a closed line (`x …`) that another tool left in any list to done.txt.
 * Lines from lists other than todo.txt get the matching `from:` field.
 */
export function archiveClosedRecord(collection: Collection, selection: Selection): Collection {
  const row = currentRecord(readRecords(collection), selection);
  if (row.file === 'done.txt' || row.record.status === 'open') throw new Error('This is not a closed item.');
  const withoutOrigin = rewriteRecordFields(row.raw, (token) => metadataToken(token)?.key === 'from' ? null : token);
  const raw = row.file === 'todo.txt' ? withoutOrigin : `${withoutOrigin.trimEnd()} from:${row.file.slice(0, -4)}`;
  const next = applyChanges(collection, new Map([[recordKey(row), null]]));
  next['done.txt'] = appendLine(next['done.txt'], raw);
  return next;
}

export function canRestoreAsDuplicate(row: LocatedRecord): boolean {
  return row.file === 'done.txt' && row.record.status === 'completed' && archiveOrigin(row) === 'todo.txt' &&
    metadataValues(row, 'rec').length > 0;
}

export function restoreRecord(collection: Collection, selection: Selection, options?: {
  duplicateOn?: string;
  proof?: OccurrenceProof;
}): Collection {
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  const destination = archiveOrigin(row);
  if (row.file !== 'done.txt' || row.record.status === 'open' || !destination) {
    throw new Error('This archive entry has no valid original list.');
  }
  const duplicateOn = options?.duplicateOn;
  const recurring = canRestoreAsDuplicate(row);
  const successor = recurring && options?.proof?.archived === row.raw
    ? unchangedSuccessor(records, options.proof) : undefined;
  if (recurring && !duplicateOn && !successor) {
    throw new Error('Duplicate this archived occurrence to avoid starting a second recurrence.');
  }
  if (duplicateOn && (!recurring || !isCalendarDate(duplicateOn))) throw new Error('This archive entry cannot be duplicated.');

  const { creationDate, priority } = row.record;
  const priorityToken = priority && `(${priority})`;
  const body = recordBody(row.raw, row.record);
  const omit = duplicateOn ? new Set([...archiveFields, 'id', 'rec', 'parent']) : archiveFields;
  const raw = [priorityToken, duplicateOn ?? creationDate ?? row.record.invalidLeadingDates?.creationDate,
    omitMetadata(body, omit).trim()].filter(Boolean).join(' ');
  const restored = parseRecord(raw, destination);
  // Compare both titles in the original list, where h: can be a horizon level.
  const original = parseRecord(row.raw, destination);
  if (!restored?.description || restored.status !== 'open' || restored.description !== original?.description || restored.priority !== priority) {
    throw new Error('This archive entry cannot be opened safely without changing its description or priority.');
  }
  if (!duplicateOn) {
    const identities = indexIdentities(records);
    if (identities.issue(row)) throw new Error('Resolve the ambiguous archive ID before restoring.');
    const parents = metadataValues(row, 'parent');
    if (destination === 'todo.txt' && parents.some(validRecordId)) {
      const parent = parents.length === 1 ? identities.resolve(parents[0]) : undefined;
      if (parent?.file !== 'todo.txt' || parent.record.status !== 'open') {
        throw new Error('Restore or resolve the parent action first.');
      }
    }
    if (destination === 'projects.txt') {
      const [tag] = restored.projects;
      if (restored.projects.length !== 1 || records.some((item) =>
        item.file === 'projects.txt' && item.record.status === 'open' && item.record.projects[0] === tag)) {
        throw new Error('This project needs exactly one unique project tag before it can be restored.');
      }
    }
  }
  const changes: Changes = new Map([[recordKey(row), null]]);
  for (const item of successor ?? []) changes.set(recordKey(item), null);
  const next = duplicateOn ? { ...collection } : applyChanges(collection, changes);
  next[destination] = appendLine(next[destination], raw);
  const restoredKey = recordKey({ file: destination, line: parseDocument(next[destination]).lines.length - 1 });
  const graph = analyzeRelationships(readRecords(next));
  if (graph.parentCycles.has(restoredKey) || graph.dependencyCycles.has(restoredKey)) {
    throw new Error('Resolve the circular relationship before restoring this item.');
  }
  return next;
}

/** Removes after: references to IDs that no record has any more, keeping the other prerequisites. */
export function removeMissingPrerequisites(collection: Collection, selection: Selection): Collection {
  const records = readRecords(collection);
  const row = currentRecord(records, selection);
  const known = new Set(records.flatMap((item) => metadataValues(item, 'id')));
  const raw = rewriteRecordFields(row.raw, (token) => {
    if (!token.startsWith('after:')) return token;
    const references = token.slice(6).split(',');
    const remaining = references.filter((id) => !validRecordId(id) || known.has(id));
    return remaining.length === references.length ? token : remaining.length ? `after:${remaining.join(',')}` : null;
  });
  if (raw === row.raw) throw new Error('This item has no missing prerequisite.');
  return applyChanges(collection, new Map([[recordKey(row), raw]]));
}

/** Keeps one of several t: or due: values, by its position in the line, and removes the others. */
export function keepDateValue(collection: Collection, selection: Selection, key: 't' | 'due', index: number): Collection {
  const row = currentRecord(readRecords(collection), selection);
  const dates = metadataValues(row, key);
  if (dates.length < 2 || !Number.isInteger(index) || index < 0 || index >= dates.length) {
    throw new Error('This item has only one date of this kind.');
  }
  let seen = -1;
  const raw = rewriteRecordFields(row.raw, (token) => {
    if (metadataToken(token)?.key !== key) return token;
    seen += 1;
    return seen === index ? token : null;
  });
  return applyChanges(collection, new Map([[recordKey(row), raw]]));
}

/** Removes the parent: link of a subtask whose parent is missing or closed (BF-05). */
export function removeParentLink(collection: Collection, selection: Selection): Collection {
  const row = currentRecord(readRecords(collection), selection);
  if (row.record.status !== 'open' || !metadataValues(row, 'parent').length) throw new Error('This item has no parent link.');
  const raw = rewriteRecordFields(row.raw, (token) => metadataToken(token)?.key === 'parent' ? null : token);
  return applyChanges(collection, new Map([[recordKey(row), raw]]));
}
