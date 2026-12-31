// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { actionViews, emptyCollection, readRecords, selectViewRows } from '@plaindo/gtdtxt-core';

const today = '2027-01-20';
const filters = { availableOnly: true, context: 'phone' };
const availability = { unconfirmedLists: ['done.txt'] };
const collection = {
  ...emptyCollection(),
  'todo.txt': 'Call client @phone after:t9\nCall office @phone\nReview budget @desk',
};

test('available-only excludes a prerequisite that may be in an unconfirmed list', () => {
  const rows = readRecords(collection);
  const [unconfirmed, ready] = rows;
  assert.equal(actionViews(rows, today, availability).all[0].reason, 'Unconfirmed prerequisite: t9');
  assert.deepEqual(selectViewRows(rows, filters, today, availability), [ready]);
  assert.deepEqual(selectViewRows(rows, filters, today), [unconfirmed, ready]);
  assert.deepEqual(selectViewRows(rows, { context: 'phone' }, today, availability), [unconfirmed, ready]);
});

test('available-only accepts a known completed prerequisite while another list is unconfirmed', () => {
  const rows = readRecords({ ...collection, 'done.txt': 'x 2027-01-19 Approve callback id:t9' });
  const phoneActions = rows.filter(({ record }) => record.contexts.includes('phone'));
  assert.deepEqual(selectViewRows(rows, filters, today, { unconfirmedLists: ['waitingfor.txt'] }), phoneActions);
});
