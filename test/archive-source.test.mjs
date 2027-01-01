// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  archiveClosedRecord, archiveOrigin, emptyCollection, readRecords, restoreRecord, selectViewRows,
} from '@plaindo/gtdtxt-core';

const today = '2027-01-20';

test('restoring an archived project requires exactly one project tag', () => {
  for (const tags of ['+a +b', '+a +a', '']) {
    const raw = 'x 2027-01-01 Launch ' + tags + ' from:projects';
    const c = { ...emptyCollection(), 'done.txt': raw };
    assert.throws(() => restoreRecord(c, readRecords(c)[0]), /project tag/u);
    assert.equal(c['done.txt'], raw);
    assert.equal(c['projects.txt'], '');
  }
  const valid = { ...emptyCollection(), 'done.txt': 'x 2027-01-01 Launch +a from:projects' };
  assert.equal(restoreRecord(valid, readRecords(valid)[0])['projects.txt'], 'Launch +a');
});

test('archives a closed Waiting For record with its actual source and restores its ID', () => {
  const collection = { ...emptyCollection(), 'waitingfor.txt': 'x Receive id:w1 from:projects' };
  const [closed] = readRecords(collection);
  assert.deepEqual(selectViewRows([closed], { archiveSource: 'waitingfor.txt' }, today), [closed]);
  const archived = archiveClosedRecord(collection, closed);
  assert.equal(archived['waitingfor.txt'], '');
  assert.equal(archived['done.txt'], 'x Receive id:w1 from:waitingfor');

  const [row] = readRecords(archived);
  assert.equal(archiveOrigin(row), 'waitingfor.txt');
  const restored = restoreRecord(archived, row);
  assert.equal(restored['waitingfor.txt'], 'Receive id:w1');
  assert.equal(restored['done.txt'], '');
});

test('strips all stale source fields when archiving from todo.txt or another list', () => {
  const original = 'x Done  work status:cancelled from:projects id:t1 from:waitingfor';
  for (const [file, expected] of [
    ['todo.txt', 'x Done  work status:cancelled id:t1'],
    ['reference.txt', 'x Done  work status:cancelled id:t1 from:reference'],
  ]) {
    const collection = { ...emptyCollection(), [file]: original };
    const [closed] = readRecords(collection);
    const archived = archiveClosedRecord(collection, closed);
    assert.equal(archived['done.txt'], expected);
    assert.equal(archiveOrigin(readRecords(archived)[0]), file);
    assert.equal(collection[file], original);
  }
});

test('preserves archived records with an unknown source and excludes them from source filters', () => {
  const raw = 'x No source\r\nx Known source from:waitingfor\r\nx Conflict from:projects from:waitingfor\r\n' +
    'x Duplicate from:todo from:todo\r\nx Unknown from:foo\r\nx Archive from:done\r\n';
  const collection = { ...emptyCollection(), 'done.txt': raw };
  const rows = readRecords(collection);
  assert.deepEqual(rows.map((row) => row.raw), raw.trimEnd().split('\r\n'));
  assert.deepEqual(rows.map(archiveOrigin), ['todo.txt', 'waitingfor.txt', undefined, undefined, undefined, undefined]);
  assert.deepEqual(selectViewRows(rows, { archiveSource: 'todo.txt' }, today), [rows[0]]);
  assert.deepEqual(selectViewRows(rows, { archiveSource: 'waitingfor.txt' }, today), [rows[1]]);
  assert.deepEqual(selectViewRows(rows, { archiveSource: 'projects.txt' }, today), []);
  for (const row of rows.slice(2)) {
    assert.throws(() => restoreRecord(collection, row), /no valid original list/u);
  }
  assert.equal(collection['done.txt'], raw);
});
