// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteRecord, deletionImpact, emptyCollection, horizonLinks, readRecords } from '@plaindo/gtdtxt-core';

function record(collection, description) {
  return readRecords(collection).find((row) => row.record.description === description);
}

test('deleting an action removes only applicable single parent fields and still removes after links', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Parent id:t1\r\nChild parent:t1\r\nDouble parent:t1 parent:t9 after:t1,t2\r\nx Closed parent:t1\r\n',
    'inbox.txt': 'Capture  parent:t1 after:t1\r\n',
    'done.txt': 'x Historical child parent:t1\r\n',
  };
  const parent = record(collection, 'Parent');
  assert.deepEqual(deletionImpact(collection, parent), { prerequisites: 2, children: 1, projectLinks: 0 });
  assert.throws(() => deleteRecord(collection, parent), /Confirm deleting/u);
  const result = deleteRecord(collection, parent, true);
  assert.equal(result['todo.txt'], 'Child\r\nDouble parent:t1 parent:t9 after:t2\r\nx Closed parent:t1\r\n');
  assert.equal(result['inbox.txt'], 'Capture  parent:t1\r\n');
  assert.equal(result['done.txt'], collection['done.txt']);
});

test('inapplicable action parent fields alone require no confirmation', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Parent id:t1\nDouble parent:t1 parent:t9\n',
    'inbox.txt': 'Capture parent:t1\n',
  };
  const parent = record(collection, 'Parent');
  assert.deepEqual(deletionImpact(collection, parent), { prerequisites: 0, children: 0, projectLinks: 0 });
  const result = deleteRecord(collection, parent);
  assert.equal(result['todo.txt'], 'Double parent:t1 parent:t9\n');
  assert.equal(result['inbox.txt'], collection['inbox.txt']);
});

test('deleting an archived action detaches a live child and preserves archived children', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Child parent:t1\n',
    'done.txt': 'x Archived parent id:t1\nx Archived child parent:t1\n',
  };
  const parent = record(collection, 'Archived parent');
  assert.deepEqual(deletionImpact(collection, parent), { prerequisites: 0, children: 1, projectLinks: 0 });
  const result = deleteRecord(collection, parent, true);
  assert.equal(result['todo.txt'], 'Child\n');
  assert.equal(result['done.txt'], 'x Archived child parent:t1\n');
});

test('deleting an area requires confirmation for active project links and keeps every stored area field', () => {
  const projects = 'Budget +budget area:h2\r\nAccounts +accounts area:h2\r\nDuplicate +two area:h2 area:h2\r\n' +
    'x Closed +old area:h2\r\nOther +other area:h9\r\n';
  const collection = { ...emptyCollection(), 'horizons.txt': 'Finance id:h2 h:2', 'projects.txt': projects, 'todo.txt': 'Check area:h2' };
  const area = record(collection, 'Finance');
  const rows = readRecords(collection);
  assert.equal(rows.filter((item) => horizonLinks(rows, item).area).length, 2);
  assert.deepEqual(deletionImpact(collection, area), { prerequisites: 0, children: 0, projectLinks: 0, areaLinks: 2 });
  assert.throws(() => deleteRecord(collection, area), /Confirm deleting/u);
  assert.equal(collection['horizons.txt'], area.raw);
  const saved = deleteRecord(collection, area, true);
  assert.deepEqual(saved, { ...collection, 'horizons.txt': '' });
  assert.equal(horizonLinks(readRecords(saved), record(saved, 'Budget')).area, undefined);
});

test('inactive area links need no deletion confirmation', () => {
  for (const [horizon, project] of [
    ['id:h2 h:2', 'area:h2 area:h2'], ['id:h2 h:2', 'area:h9'], ['id:h2 h:3', 'area:h2'],
    ['id:h2 h:2 h:2', 'area:h2'], ['id:h2 id:h2 h:2', 'area:h2'], ['id:bad h:2', 'area:bad'],
    ['id:h2 h:2\nOther id:h2 h:2', 'area:h2'],
  ]) {
    const collection = { ...emptyCollection(), 'horizons.txt': 'Finance ' + horizon, 'projects.txt': 'Budget +budget ' + project };
    const area = record(collection, 'Finance');
    assert.equal(horizonLinks(readRecords(collection), record(collection, 'Budget')).area, undefined);
    assert.deepEqual(deletionImpact(collection, area), { prerequisites: 0, children: 0, projectLinks: 0 });
    assert.equal(deleteRecord(collection, area)['projects.txt'], collection['projects.txt']);
  }
});

test('deleting a horizon removes only single parent links from eligible lower horizons', () => {
  const collection = {
    ...emptyCollection(),
    'horizons.txt': 'Vision h:4 id:h4\nArea h:2 parent:h4\nPeer h:4 parent:h4\n' +
      'Purpose h:5 parent:h4\nUnknown h:2 h:3 parent:h4\nAmbiguous h:3 parent:h4 parent:h5\n',
    'todo.txt': 'Action parent:h4\n',
  };
  const parent = record(collection, 'Vision');
  assert.deepEqual(deletionImpact(collection, parent), { prerequisites: 0, children: 1, projectLinks: 0 });
  const result = deleteRecord(collection, parent, true);
  assert.equal(result['horizons.txt'], 'Area h:2\nPeer h:4 parent:h4\n' +
    'Purpose h:5 parent:h4\nUnknown h:2 h:3 parent:h4\nAmbiguous h:3 parent:h4 parent:h5\n');
  assert.equal(result['todo.txt'], collection['todo.txt']);
});
