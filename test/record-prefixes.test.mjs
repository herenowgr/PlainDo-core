// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import * as lists from '@plaindo/gtdtxt-core';
import { keepDateValue, removeMissingPrerequisites, removeParentLink } from '@plaindo/gtdtxt-core/writing/recordLifecycle';

const day = '2026-12-31';
const todo = text => ({ ...lists.emptyCollection(), 'todo.txt': text });
const rows = lists.readRecords;
const compact = row => [row.record.status, row.record.description, row.record.creationDate ?? '', row.record.priority ?? ''];

test('deleting a prerequisite or repairing a field preserves the other task', () => {
  const start = todo('Parent id:t1\r\nx\tafter:t1 Call id:t3\r\nNext after:t3');
  const next = lists.deleteRecord(start, rows(start)[0], true);
  const cleaned = [
    ['x\tafter:t8 Call id:t3', removeMissingPrerequisites],
    ['x\tparent:t8 Call id:t3', removeParentLink],
    ['x\tdue:2026-02-01 Call due:2026-02-02 id:t3', (c, row) => keepDateValue(c, row, 'due', 1)],
  ].map(([text, repair]) => {
    const c = todo(text);
    return compact(rows(repair(c, rows(c)[0]))[0]);
  });
  const open = ['open', 'x Call', '', ''];
  assert.deepEqual([compact(rows(next)[0]), lists.actionViews(rows(next), day).next.map(x => x.raw), ...cleaned],
    [open, [rows(next)[0].raw], open, open, open]);
});

test('tickler activation preserves literal x and reports titles that would become fields', () => {
  for (const inbox of ['', '\uFEFF', 'Existing\r\n']) {
    const safe = ['\uFEFFx Trip id:t5 t:2026-12-31', 'x\tt:2026-12-31 Call id:t6'];
    const unsafe = ['t:2026-12-31 2027-01-05 Trip id:t7', 't:2026-12-31 (A) Flight id:t8'];
    const later = 'Later t:2027-01-01';
    const original = { ...lists.emptyCollection(), 'inbox.txt': inbox, 'ticklers.txt': [later, ...safe, ...unsafe].join('\n') };
    const { collection, activated, blocked } = lists.activateTicklers(original, day);
    assert.deepEqual(activated, safe);
    assert.deepEqual(blocked, unsafe);
    assert.equal(collection['ticklers.txt'], [later, ...unsafe].join('\n'));
    const moved = rows(collection).filter(row => row.file === 'inbox.txt').slice(-2);
    assert.deepEqual(moved.map(compact), [['open', 'x Trip', '', ''], ['open', 'x Call', '', '']]);
    assert.deepEqual(moved.map(row => row.record.metadata), [[{ key: 'id', value: 't5' }], [{ key: 'id', value: 't6' }]]);
    assert.equal(lists.activateTicklers(collection, day).collection, collection);
  }
});

test('removing a prerequisite before a tab also preserves a completed record', () => {
  const original = todo('Parent id:t1\nx after:t1\tCall id:t2');
  const next = lists.deleteRecord(original, rows(original)[0], true);
  assert.deepEqual(compact(rows(next)[0]), ['completed', 'Call', '', '']);
});

test('restore refuses to turn archive text into a new priority', () => {
  const raw = 'x 2026-12-31 (A) Flight id:t4';
  const original = { ...lists.emptyCollection(), 'done.txt': raw };
  assert.throws(() => lists.restoreRecord(original, rows(original)[0]), /safely/u);
  assert.equal(original['done.txt'], raw);
});

test('a literal FEFF cannot turn the first unchecked checklist item into a checked item', () => {
  const value = '\uFEFFx One';
  assert.throws(() => lists.appendChecklistItem('', value), /byte order mark/u);
  for (const text of ['\uFEFF', 'Existing\r\n']) {
    const last = lists.checklistItems(lists.appendChecklistItem(text, value)).at(-1);
    assert.deepEqual([last.text, last.checked], [value, false]);
  }
});
