// SPDX-License-Identifier: MIT
import { decodeLinkValue as decodeFileLink } from '../models/attachments.ts';
import type { CollectionFile, GtdRecord } from '../models/document.ts';
import { parseRecord } from '../parser/parseDocument.ts';
import {
  displayMetadataValue, encodeMetadataValue, isContextToken, isDescriptionToken, isProjectToken, metadataToken,
} from '../parser/tokens.ts';
import { recordBody, rewriteTokens } from '../serializer/recordText.ts';
import { isEnergyContext } from '../rules/energy.ts';
import type { EnergyContext } from '../rules/energy.ts';

export type Field = 'projects' | 'contexts' | 'priority' | 't' | 'due' | 'est' | 'rec' | 'who' | 'h' | 'url' | 'file';
export type Fields = Partial<Record<Field, string>>;

export function values(record: GtdRecord | null, key: string): string[] {
  return record?.metadata.filter((field) => field.key === key).map((field) => field.value) ?? [];
}

export function nativeFileFieldValue(value: string) {
  const path = decodeFileLink(value);
  return /[\r\n\u0000\u2028\u2029]/u.test(path) ? value : path;
}

export function fieldValue(record: GtdRecord | null, field: Field): string {
  switch (field) {
    case 'projects': return record?.projects.join(' ') ?? '';
    case 'contexts': return record?.contexts.join(' ') ?? '';
    case 'priority': return record?.priority ?? '';
    case 'url': return values(record, field).join('\n');
    case 'file': return values(record, field).map(nativeFileFieldValue).join('\n');
    default: return displayMetadataValue(field, values(record, field)[0] ?? '');
  }
}

export function tokens(value: string): string[] {
  return value.trim().split(/\s+/u).filter(Boolean);
}

/** A validation error that belongs to one editor field, so the UI can show it there. */
export class FieldError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'FieldError';
    this.field = field;
  }
}

/** Only for whole records. Removing a leading field can expose a date or priority in the title. */
export function rewriteRecordFields(raw: string, change: (token: string) => string | null): string {
  const updated = rewriteTokens(raw, change);
  if (updated !== raw && parseRecord(updated)?.description !== parseRecord(raw)?.description) {
    throw new FieldError('description', 'This change would alter the description. Edit the line first.');
  }
  return updated;
}

/** Entries of a multi-value link field: one per line, spaces kept inside an entry. */
export function linkEntries(value: string): string[] {
  return value.split(/\r?\n/u).map((entry) => entry.trim()).filter(Boolean);
}

export function draftActionContexts(
  original: readonly string[], contexts: string | undefined, energy: EnergyContext | '' | undefined,
): string {
  if (contexts === undefined && energy === undefined) return original.map((context) => `@${context}`).join(' ');

  const execution = contexts === undefined ? original.filter((context) => !isEnergyContext(context))
    : tokens(contexts).map((tag) => tag.replace(/^@/u, ''));
  if (contexts !== undefined && execution.some(isEnergyContext)) {
    throw new FieldError('contexts', 'Choose an energy level in Energy required and remove its tag from Contexts.');
  }
  const energyTags = energy === undefined ? original.filter(isEnergyContext) : energy ? [energy] : [];
  return [...execution, ...energyTags].map((context) => `@${context}`).join(' ');
}

export function projectSuggestion(description: string): string {
  const tag = description.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)?.join('_') ?? '';
  return isProjectToken(`+${tag}`) ? tag : '';
}

type Slot = { spaces: string; token: string };

function slots(text: string): Slot[] {
  return [...text.matchAll(/(\s*)(\S+)/gu)].map((match) => ({ spaces: match[1], token: match[2] }));
}

/** Longest common subsequence of two word lists, as pairs of indexes. */
function commonWords(before: readonly string[], after: readonly string[]): Map<number, number> {
  const table = before.map(() => new Array<number>(after.length + 1).fill(0));
  table.push(new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i][j] = before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const pairs = new Map<number, number>();
  for (let i = 0, j = 0; i < before.length && j < after.length;) {
    if (before[i] === after[j]) pairs.set(i++, j++);
    else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

/**
 * Replaces the description words of a record body and keeps every tag and
 * metadata token next to the word it followed. Words the user kept stay in
 * place; new words go where the user typed them.
 */
function replaceDescription(body: Slot[], words: readonly string[], file?: CollectionFile): Slot[] {
  const oldWords = body.filter((slot) => isDescriptionToken(slot.token, file)).map((slot) => slot.token);
  const pairs = commonWords(oldWords, words);
  const matches = pairs.values();
  let nextMatch = matches.next().value ?? words.length;
  // Anchor: index of the new word each non-description token follows (-1 = before all words).
  const anchored = new Map<number, Slot[]>();
  let seen = -1;
  let anchor = -1;
  let matchedOld = -1;
  let matchedNew = -1;
  for (const slot of body) {
    if (isDescriptionToken(slot.token, file)) {
      seen += 1;
      if (pairs.has(seen)) {
        matchedOld = seen;
        matchedNew = pairs.get(seen)!;
        nextMatch = matches.next().value ?? words.length;
      }
      // A field following deleted words must stay before the next retained word and its fields.
      anchor = Math.min(matchedNew + seen - matchedOld, nextMatch - 1);
      continue;
    }
    const group = anchored.get(anchor) ?? [];
    group.push(slot);
    anchored.set(anchor, group);
  }
  const result: Slot[] = [...(anchored.get(-1) ?? [])];
  words.forEach((word, index) => {
    result.push({ spaces: ' ', token: word });
    result.push(...(anchored.get(index) ?? []));
  });
  return result;
}

export function sameItems(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n');
}

/** Removes tokens that are no longer wanted and adds new ones after the last token of the same kind. */
function replaceTokens(body: Slot[], current: readonly string[], wanted: readonly string[], belongs: (token: string) => boolean): Slot[] {
  const remaining = new Map<string, number>();
  for (const token of wanted) remaining.set(token, (remaining.get(token) ?? 0) + 1);
  const kept: Slot[] = [];
  let last = -1;
  for (const slot of body) {
    if (current.includes(slot.token) && belongs(slot.token)) {
      const left = remaining.get(slot.token) ?? 0;
      if (left === 0) continue;
      remaining.set(slot.token, left - 1);
      kept.push(slot);
      last = kept.length - 1;
    } else {
      kept.push(slot);
    }
  }
  const added = wanted.filter((token) => {
    const left = remaining.get(token) ?? 0;
    if (left === 0) return false;
    remaining.set(token, left - 1);
    return true;
  }).map((token) => ({ spaces: ' ', token }));
  kept.splice(last < 0 ? kept.length : last + 1, 0, ...added);
  return kept;
}

export function draftRecordLine(
  original: string,
  description: string,
  fields: Fields,
  creationDate?: string,
  file?: CollectionFile,
): string {
  const record = parseRecord(original, file);
  const currentDescription = description.trim();
  const contexts = fields.contexts === undefined ? record?.contexts ?? [] : tokens(fields.contexts).map((tag) => tag.replace(/^@/u, ''));
  const changed = Object.entries(fields).filter(([field, value]) =>
    (field === 'contexts' ? contexts.join(' ') : value) !== fieldValue(record, field as Field));
  if (record && currentDescription === record.description && changed.length === 0) return original;
  if (/[\r\n]/u.test(currentDescription)) throw new FieldError('description', 'Enter a description on one line.');

  const words = tokens(currentDescription);
  const misplaced = words.find((word) => !isDescriptionToken(word, file));
  if (misplaced) {
    throw new FieldError('description', `“${misplaced}” would be read as a tag or field. Use the separate fields, or edit the plain-text line.`);
  }

  const priority = fields.priority ?? record?.priority;
  const date = record?.creationDate ?? record?.invalidLeadingDates?.creationDate ?? creationDate;
  const prefixLength = record ? original.length - recordBody(original, record).length : 0;
  let body = slots(original.slice(prefixLength));
  if (!record || currentDescription !== record.description) body = replaceDescription(body, words, file);

  for (const [field, value] of changed) {
    if (field === 'priority') continue;
    if (field === 'projects') {
      const wanted = tokens(value).map((tag) => `+${tag.replace(/^\+/u, '')}`);
      if (wanted.some((tag) => !isProjectToken(tag))) throw new FieldError('projects', 'Include a non-digit character in each project tag.');
      const current = (record?.projects ?? []).map((tag) => `+${tag}`);
      if (!sameItems(current, wanted)) body = replaceTokens(body, current, wanted, isProjectToken);
      continue;
    }
    if (field === 'contexts') {
      const wanted = contexts.map((tag) => `@${tag}`);
      const current = (record?.contexts ?? []).map((tag) => `@${tag}`);
      if (!sameItems(current, wanted)) body = replaceTokens(body, current, wanted, isContextToken);
      continue;
    }
    const stored = values(record, field);
    const current = stored.map((entry) => `${field}:${entry}`);
    const entries = (field === 'url' || field === 'file' ? linkEntries(value) : [value.trim()].filter(Boolean))
      .map((entry) => {
        if (field !== 'file') {
          if (field !== 'who' && field !== 'url' && /\s/u.test(entry)) {
            throw new FieldError(field, `The ${field}: value must be a single token.`);
          }
          return `${field}:${encodeMetadataValue(field, entry)}`;
        }
        const index = stored.findIndex((value) => nativeFileFieldValue(value) === entry);
        // Keep the original spelling of a retained file link, including legacy escapes.
        if (index >= 0) return `file:${stored.splice(index, 1)[0]}`;
        return `file:${encodeMetadataValue('file', entry)}`;
      });
    if (field === 'url' || field === 'file') {
      if (!sameItems(current, entries)) body = replaceTokens(body, current, entries, (token) => metadataToken(token)?.key === field);
      continue;
    }
    // Single-value field: change its first occurrence and leave any later copy as it is. A start or due date set in
    // the editor replaces every copy, because the editor shows one date and duplicates block the item (2026-12-13).
    const first = body.findIndex((slot) => metadataToken(slot.token)?.key === field);
    if (first < 0) {
      if (entries.length) body.push({ spaces: ' ', token: entries[0] });
    } else if (entries.length) {
      body[first] = { ...body[first], token: entries[0] };
    } else {
      body.splice(first, 1);
    }
    if (first >= 0 && (field === 't' || field === 'due')) {
      body = body.filter((slot, index) => (entries.length > 0 && index <= first) || metadataToken(slot.token)?.key !== field);
    }
  }

  const text = body.map(({ spaces, token }, index) => (index === 0 ? '' : spaces || ' ') + token).join('');
  const raw = [priority && `(${priority})`, date, text].filter(Boolean).join(' ');
  const edited = parseRecord(raw, file);
  if (edited?.description !== words.join(' ')) {
    throw new FieldError('description', 'Use the separate fields for tags and metadata, or edit the plain-text line.');
  }
  return raw;
}
