// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actionViews, archiveClosedRecord, closeRecordChange, closureImpact, emptyCollection, horizonLinks,
  readRecords, restoreRecord, weeklyReview,
} from '@plaindo/gtdtxt-core';

const date = '2027-01-20';
const completeAll = { outcome: 'completed', descendants: 'complete', date };

test('previews repeat rules, project choices and warnings for individual open subtasks', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': [
      'Parent id:t1',
      'Choose recurrence parent:t1 rec:2d rec:1w',
      'Choose project parent:t1 +a +b rec:1w',
      'Invalid recurrence parent:t1 rec:1b',
      'Non-recurring subtask parent:t1',
    ].join('\n'),
  };
  const [parent, chooseRule, chooseProject] = readRecords(collection);
  const impact = closureImpact(collection, parent, date);
  assert.equal(impact.recurrenceChoices, undefined);
  const [rule, project, invalid] = impact.descendantRecurrence;
  assert.equal(impact.descendantRecurrence.length, 3);
  assert.equal(rule.line, chooseRule.line);
  assert.equal(rule.raw, chooseRule.raw);
  assert.equal(rule.title, 'Choose recurrence');
  assert.deepEqual(rule.recurrenceChoices.rules.map(({ value }) => value), ['2d', '1w']);
  assert.equal(project.line, chooseProject.line);
  assert.deepEqual(project.recurrenceChoices.projects, ['a', 'b']);
  assert.match(invalid.recurrenceWarning, /not supported/u);
  const completed = closeRecordChange(collection, parent, {
    ...completeAll,
    descendantRecurrence: { [rule.line]: { rule: null }, [project.line]: { project: 'b' } },
  });
  assert.deepEqual(completed.nextOccurrences, ['2027-01-20 Choose project parent:t1 +b rec:1w t:2027-01-27']);
});

test('reserves the IDs assigned to Weekly Reviews in the same completion', (t) => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Review parent id:t1 t:2027-01-01 rec:+1w file:checklists/a.txt plaindo-weekly:reset\n' +
      'Review child id:t2 parent:t1 t:2027-01-02 rec:+1w file:checklists/b.txt plaindo-weekly:reset',
  };
  const [parent] = readRecords(collection);
  const draws = [55, 55, 56];
  t.mock.method(crypto, 'getRandomValues', (buffer) => buffer.fill(draws.shift()));
  const { collection: completed } = closeRecordChange(collection, parent, completeAll);
  const successors = readRecords(completed).filter(({ file }) => file === 'todo.txt');
  assert.deepEqual(successors.map((row) => weeklyReview(row)?.id), ['t55', 't56']);
});

test('archives and restores a horizon with a higher-level parent', () => {
  const collection = {
    ...emptyCollection(),
    'horizons.txt': 'Vision id:h1 h:5\nx 2026-12-20 Goal id:h2 h:3 parent:h1\r\n',
  };
  const [, goal] = readRecords(collection);
  const archived = archiveClosedRecord(collection, goal);
  const archivedGoal = readRecords(archived).find(({ file }) => file === 'done.txt');
  const restored = restoreRecord(archived, archivedGoal);
  const records = readRecords(restored);
  const reopened = records.find(({ record }) => record.description === 'Goal');
  assert.equal(reopened.raw, 'Goal id:h2 h:3 parent:h1');
  assert.equal(reopened.file, 'horizons.txt');
  assert.equal(horizonLinks(records, reopened).parent?.record.description, 'Vision');
  assert.equal(restored['done.txt'], '');
});

test('an archived subtask with an inactive parent link does not block parent completion', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Parent id:t1',
    'done.txt': 'x 2026-12-01 Old parent:t1 parent:t9\r\n',
  };
  const parent = readRecords(collection).find(({ file }) => file === 'todo.txt');
  assert.equal(closureImpact(collection, parent, date).descendants, 0);
  const { collection: completed } = closeRecordChange(collection, parent, { outcome: 'completed', date });
  assert.equal(completed['todo.txt'], '');
  assert.equal(completed['done.txt'], collection['done.txt'] + 'x 2027-01-20 Parent id:t1\r\n');
});

test('a closed parent link cannot create a cycle in the open completion tree', () => {
  const collection = {
    ...emptyCollection(),
    'todo.txt': 'Parent id:t1 parent:t2\r\n',
    'done.txt': 'x 2027-01-01 Old child id:t2 parent:t1\r\n',
  };
  const rows = readRecords(collection);
  const parent = rows.find(({ file }) => file === 'todo.txt');
  assert.equal(actionViews(rows, date).next[0].raw, parent.raw);
  assert.equal(closureImpact(collection, parent, date).descendants, 0);
  const { collection: completed } = closeRecordChange(collection, parent, { outcome: 'completed', date });
  assert.equal(completed['todo.txt'], '');
  assert.equal(completed['done.txt'], collection['done.txt'] + 'x 2027-01-20 Parent id:t1 parent:t2\r\n');
});

test('Complete all follows open descendants without crossing a closed intermediate action', () => {
  const closed = 'x 2027-01-01 Old child id:t2 parent:t1\n';
  for (const file of ['todo.txt', 'done.txt']) {
    const collection = {
      ...emptyCollection(),
      'todo.txt': 'Parent id:t1\nOpen child parent:t1\nOpen action parent:t2\n',
    };
    collection[file] += closed;
    const parent = readRecords(collection).find(({ record }) => record.description === 'Parent');
    assert.equal(closureImpact(collection, parent, date).descendants, 1);
    const { collection: completed } = closeRecordChange(collection, parent, completeAll);
    assert.match(completed['done.txt'], /x 2027-01-20 Open child parent:t1/u);
    assert.equal(completed['todo.txt'], 'Open action parent:t2\n' + (file === 'todo.txt' ? closed : ''));
    assert.ok(completed[file].includes(closed));
  }
});
