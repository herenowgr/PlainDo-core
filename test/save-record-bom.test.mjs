// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyCollection, FieldError, readRecords, saveRecord } from '@plaindo/gtdtxt-core';

const descriptionError = (error) => error instanceof FieldError && error.field === 'description';

test('saves a first record without introducing a file BOM', () => {
  const collection = emptyCollection();
  const stored = '(A) 2027-01-20 Call\uFEFF@phone';
  const saved = saveRecord(collection, { destination: 'todo.txt', raw: `\uFEFF\uFEFF${stored}` });
  assert.deepEqual(saved, { ...collection, 'todo.txt': stored });
  const [record] = readRecords(saved);
  assert.equal(record.record.status, 'open');
  assert.equal(record.record.creationDate, '2027-01-20');
  assert.equal(record.record.priority, 'A');
  assert.deepEqual(record.record.contexts, ['phone']);
});

test('rejects closed input when stripping a would-be file BOM on creation or first-line edit', () => {
  const collection = emptyCollection();
  const destination = 'todo.txt';
  for (const raw of ['\uFEFFx Closed', '\uFEFF\uFEFFx Archived status:cancelled']) {
    assert.throws(() => saveRecord(collection, { destination, raw }), descriptionError);
  }
  const original = { ...collection, [destination]: 'Call\r\n\r\nUnchanged  row\n' };
  const [source] = readRecords(original);
  assert.throws(() => saveRecord(original, { source, destination, raw: '\uFEFFx Closed' }), descriptionError);
  const saved = saveRecord(original, { source, destination, raw: '\uFEFFCall back' });
  assert.equal(saved[destination], 'Call back\r\n\r\nUnchanged  row\n');
  assert.equal(original[destination], 'Call\r\n\r\nUnchanged  row\n');
});

test('preserves an existing file BOM and treats a FEFF inside the file as record whitespace', () => {
  const destination = 'todo.txt';
  const original = { ...emptyCollection(), [destination]: '\uFEFF' };
  const first = saveRecord(original, { destination, raw: 'Call' });
  assert.equal(first[destination], '\uFEFFCall');
  const [source] = readRecords(first);
  const saved = saveRecord(first, { source, destination, raw: '\uFEFFx Title' });
  assert.equal(saved[destination], '\uFEFF\uFEFFx Title');
  assert.equal(readRecords(saved)[0].record.status, 'open');

  const nonempty = { ...emptyCollection(), [destination]: 'Keep  x\r\n\r\n' };
  const appended = saveRecord(nonempty, { destination, raw: '\uFEFFx Title' });
  assert.equal(appended[destination], 'Keep  x\r\n\r\n\uFEFFx Title\r\n');
  assert.deepEqual(readRecords(appended).map(({ record }) => record.status), ['open', 'open']);
});

test('rechecks the first-line prefix when moving a record and removing incompatible fields', () => {
  const collection = { ...emptyCollection(), 'todo.txt': '\uFEFFest:5m\uFEFFx Call\r\nOther  task\n' };
  const [source] = readRecords(collection);
  const options = { source, destination: 'waitingfor.txt', raw: source.raw, removeIncompatible: true };
  assert.throws(() => saveRecord(collection, options), descriptionError);
  const moved = saveRecord(collection, { ...options, raw: '\uFEFFCall back est:5m' });
  assert.equal(moved['todo.txt'], '\uFEFFOther  task\n');
  assert.equal(moved['waitingfor.txt'], 'Call back');
  assert.equal(readRecords(moved).find(({ file }) => file === 'waitingfor.txt').record.status, 'open');
});
