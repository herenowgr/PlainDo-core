// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveClosedRecord, closeRecordChange, emptyCollection, readRecords, restoreRecord } from '@plaindo/gtdtxt-core';

const date = '2027-01-20';

test('keeps a completed last-row project with its BOM and CRLF while archiving cancelled items', () => {
  const collection = {
    ...emptyCollection(),
    'projects.txt': '\uFEFFPlan trip +trip id:p1 from:todo\r\n',
    'todo.txt': 'Book tickets +trip\nCheck bag +trip +other',
    'done.txt': 'x 2027-01-19 Old\r\n',
  };
  const project = readRecords(collection).find(({ file }) => file === 'projects.txt');
  const options = { outcome: 'completed', date, cancelExclusive: true };
  const kept = closeRecordChange(collection, project, { ...options, archiveCompleted: false });
  assert.deepEqual(kept, { collection: {
    ...collection,
    'projects.txt': '\uFEFFx 2027-01-20 Plan trip +trip id:p1\r\n',
    'todo.txt': 'Check bag +trip +other',
    'done.txt': 'x 2027-01-19 Old\r\nx 2027-01-20 Book tickets +trip status:cancelled\r\n',
  } });
  assert.deepEqual(closeRecordChange(collection, project, options), { collection: {
    ...collection,
    'projects.txt': '\uFEFF',
    'todo.txt': 'Check bag +trip +other',
    'done.txt': 'x 2027-01-19 Old\r\nx 2027-01-20 Plan trip +trip id:p1 from:projects\r\n' +
      'x 2027-01-20 Book tickets +trip status:cancelled\r\n',
  } });
});

test('appends retained completions after successors and keeps the archive restore proof', () => {
  const collection = { ...emptyCollection(), 'todo.txt': 'Inspect room id:t1 rec:1d\r\nMove chair parent:t1\r\n' };
  const [parent] = readRecords(collection);
  const kept = closeRecordChange(collection, parent, {
    outcome: 'completed', date, descendants: 'complete', archiveCompleted: false,
  });
  assert.deepEqual(kept, {
    collection: {
      ...collection,
      'todo.txt': '2027-01-20 Inspect room rec:1d t:2027-01-21\r\n' +
        'x 2027-01-20 Inspect room id:t1 rec:1d\r\nx 2027-01-20 Move chair parent:t1\r\n',
    },
    proof: {
      archived: 'x 2027-01-20 Inspect room id:t1 rec:1d',
      next: ['2027-01-20 Inspect room rec:1d t:2027-01-21'],
    },
    nextOccurrences: ['2027-01-20 Inspect room rec:1d t:2027-01-21'],
  });
  const retained = readRecords(kept.collection).find(({ record }) => record.description === 'Inspect room' && record.status === 'completed');
  const archived = archiveClosedRecord(kept.collection, retained);
  const closed = readRecords(archived).find(({ file }) => file === 'done.txt');
  assert.equal(restoreRecord(archived, closed, { proof: kept.proof })['todo.txt'],
    'x 2027-01-20 Move chair parent:t1\r\nInspect room id:t1 rec:1d\r\n');
});

test('both recurring successors and retained completions keep the list ending', () => {
  const collection = { ...emptyCollection(), 'todo.txt': 'Inspect id:t1 rec:1d\r\nClean parent:t1 rec:1d\r\n' };
  const options = { outcome: 'completed', date, descendants: 'complete' };
  const mixed = { ...collection, 'todo.txt': collection['todo.txt'].replace('\r\n', '\n') };
  const [parent] = readRecords(collection);
  const successors = [
    '2027-01-20 Inspect rec:1d t:2027-01-21',
    '2027-01-20 Clean parent:t1 rec:1d t:2027-01-21',
  ];
  assert.equal(closeRecordChange(mixed, readRecords(mixed)[0], options).collection['todo.txt'], successors.join('\n'));
  assert.equal(closeRecordChange(collection, parent, { ...options, archiveCompleted: false }).collection['todo.txt'],
    [...successors, 'x 2027-01-20 Inspect id:t1 rec:1d', 'x 2027-01-20 Clean parent:t1 rec:1d', ''].join('\r\n'));
  assert.equal(closeRecordChange(collection, parent, options).collection['todo.txt'], [...successors, ''].join('\r\n'));
});
