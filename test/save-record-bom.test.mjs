// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { actionViews, closeRecordChange, deleteRecord, emptyCollection, FieldError, parseDocument, readRecords, saveRecord } from '@plaindo/gtdtxt-core';

const descriptionError = (error) => error instanceof FieldError && error.field === 'description';

test('removing a row between CR and a blank LF line keeps both line breaks', () => {
  for (const tail of ['\nFinal', '\n\nFinal', '\n']) {
    const c = { ...emptyCollection(), 'todo.txt': 'First\rTask\n' + tail };
    const updated = deleteRecord(c, readRecords(c)[1]);
    const lines = parseDocument(updated['todo.txt']).lines;
    assert.equal(lines[0].ending, '\r');
    assert.deepEqual(lines.map(line => line.raw), parseDocument(c['todo.txt']).lines.filter((_, i) => i !== 1).map(line => line.raw));
  }
});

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

test('removing the first row keeps a following FEFF inside its record and its dependent blocked', () => {
  const date = '2027-01-03';
  for (const ending of ['\n', '\r\n', '\r']) for (const bom of ['', '\uFEFF']) {
    const tail = '\uFEFFx open id:t9' + ending + 'Next after:t9' + ending;
    const base = { ...emptyCollection(), 'todo.txt': bom + 'First' + ending + tail };
    const [source, original] = readRecords(base);
    for (const saved of [
      deleteRecord(base, source),
      closeRecordChange(base, source, { outcome: 'completed', date }).collection,
      saveRecord(base, { source, destination: 'inbox.txt', raw: source.raw }),
    ]) {
      const rows = readRecords(saved);
      const row = rows.find(({ file }) => file === 'todo.txt');
      assert.equal(saved['todo.txt'], (bom || ending) + tail);
      assert.deepEqual(row.record, original.record);
      assert.equal(row.raw, original.raw);
      assert.deepEqual(actionViews(rows, date).next.map((entry) => entry.record.description), ['x open']);
    }
  }
});

test('closing several leading rows retains one separator before a last row starting with FEFF', () => {
  const raw = 'First id:t1\r\nSubtask parent:t1\r\n\uFEFFx open';
  const base = { ...emptyCollection(), 'todo.txt': raw };
  const [source] = readRecords(base);
  const { collection } = closeRecordChange(base, source, { outcome: 'completed', descendants: 'complete', date: '2027-01-03' });
  assert.equal(collection['todo.txt'], '\r\n\uFEFFx open');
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
