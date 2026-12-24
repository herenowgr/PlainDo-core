// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeRecordChange, draftRecordLine, emptyCollection, FieldError, parseRecurrence, readRecords,
  recordEstimateMinutes, saveRecord, selectViewRows,
} from '@plaindo/gtdtxt-core';

test('reads and edits estimates and repeat intervals without discarding leading zeros', () => {
  const raw = 'Read notes est:05m rec:01d';
  const collection = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
  const [source] = readRecords(collection);
  assert.equal(source.raw, raw);
  assert.equal(recordEstimateMinutes(source), 5);
  assert.deepEqual(selectViewRows([source], { maxEstimate: 5 }, '2027-01-20'), [source]);
  assert.deepEqual(selectViewRows([source], { maxEstimate: 4 }, '2027-01-20'), []);

  const edited = draftRecordLine(source.raw, 'Review notes', { contexts: '@home' });
  const saved = saveRecord(collection, { source, destination: 'todo.txt', raw: edited });
  assert.equal(readRecords(saved)[0].raw, 'Review notes est:05m rec:01d @home');
});

test('uses the completion date or scheduled date for a repeat interval with leading zeros', () => {
  for (const { rule, date, expected } of [
    { rule: '01d', date: '', expected: '2027-01-21' },
    { rule: '+01d', date: 't:2027-01-04 ', expected: '2027-01-05' },
  ]) {
    const raw = `Read notes ${date}rec:${rule}`;
    const collection = saveRecord(emptyCollection(), { destination: 'todo.txt', raw });
    const [source] = readRecords(collection);
    assert.deepEqual(parseRecurrence(rule), { interval: 1, unit: 'd', scheduled: rule.startsWith('+') });

    const { proof } = closeRecordChange(collection, source, { outcome: 'completed', date: '2027-01-20' });
    assert.equal(proof?.next.length, 1);
    const [next] = readRecords({ ...emptyCollection(), 'todo.txt': proof.next[0] });
    assert.deepEqual(next.record.metadata.find(({ key }) => key === 't'), { key: 't', value: expected });
    assert.deepEqual(next.record.metadata.find(({ key }) => key === 'rec'), { key: 'rec', value: rule });
  }
});

test('rejects zero estimates and repeat intervals while retaining imported values', () => {
  const raw = 'Read notes est:00m rec:00d';
  const collection = { ...emptyCollection(), 'todo.txt': raw };
  const [source] = readRecords(collection);
  assert.equal(source.raw, raw);
  assert.equal(recordEstimateMinutes(source), Infinity);
  assert.equal(parseRecurrence('00d'), undefined);
  assert.equal(parseRecurrence('+00d'), undefined);
  for (const [field, value] of [['est', '00m'], ['rec', '00d']]) {
    assert.throws(
      () => saveRecord(emptyCollection(), { destination: 'todo.txt', raw: `Read notes ${field}:${value}` }),
      (error) => error instanceof FieldError && error.field === field,
    );
  }
});
