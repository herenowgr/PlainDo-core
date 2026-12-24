// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { closeRecordChange, emptyCollection, readRecords, weeklyReview } from '@plaindo/gtdtxt-core';

const previousId = 't1';
const previousRun = 'a'.repeat(32);
const path = 'checklists/review.txt';
const date = '2027-01-01';

function reviewCollection(recurrence) {
  return {
    ...emptyCollection(),
    'todo.txt': `Weekly Review id:${previousId} t:${date} rec:${recurrence} file:${path} plaindo-weekly:reset plaindo-weekly-run:${previousRun}`,
  };
}

test('one scheduled week remains a managed Weekly Review with or without leading zeros', () => {
  for (const recurrence of ['+1w', '+01w', '+0001w']) {
    const collection = reviewCollection(recurrence);
    const [row] = readRecords(collection);
    assert.deepEqual(weeklyReview(row), { id: previousId, date, path, run: previousRun, day: 5, reset: true });

    const completed = closeRecordChange(collection, row, { outcome: 'completed', date: '2027-01-20' });
    const successor = readRecords(completed.collection).find(({ file }) => file === 'todo.txt');
    const review = weeklyReview(successor);
    assert.match(review.id, /^t[0-9]+$/u);
    assert.notEqual(review.id, previousId);
    assert.equal(review.run, review.id);
    assert.notEqual(review.run, previousRun);
    assert.equal(review.date, '2027-01-08');
    assert.equal(review.path, path);
    assert.ok(successor.raw.includes(` rec:${recurrence} `));
    assert.match(completed.collection['done.txt'], new RegExp(`plaindo-weekly-run:${previousRun}$`, 'u'));
  }
});

test('other schedules and invalid rules do not identify a managed Weekly Review', () => {
  for (const recurrence of ['+02w', '01w', '+0w', '+7d', '+01W', 'invalid']) {
    const [row] = readRecords(reviewCollection(recurrence));
    assert.equal(weeklyReview(row), undefined, recurrence);
  }
});
