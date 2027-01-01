// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendChecklistItem, checklistEntries, checklistItems, emptyCollection, prepareWeeklyChecklist, renameContextTag,
  setChecked, templateCopy, uncheckAll,
  uncheckedTemplateText, weeklyChecklistReceiptPath,
} from '@plaindo/gtdtxt-core';
import {
  AmbiguousTemplateItemError, reapplyCheck, UnrepresentableChecklistItemError,
} from '@plaindo/gtdtxt-core/models/checklists';
import { readContexts, updateContextsText } from '@plaindo/gtdtxt-core/models/contexts';

test('checklists preserve CR and mixed endings through edits, copies and retries', () => {
  const original = 'x A\rx B\rC';
  assert.deepEqual(checklistItems(original).map(({ text, checked }) => [text, checked]),
    [['A', true], ['B', true], ['C', false]]);
  assert.equal(setChecked(original, 1, false), 'x A\rB\rC');
  assert.equal(templateCopy(original), 'A\rB\rC');
  assert.equal(appendChecklistItem(original, 'D'), 'x A\rx B\rC\rD');
  assert.equal(appendChecklistItem(original + '\r', 'D'), 'x A\rx B\rC\rD\r');
  const mixed = '\uFEFFNote\r\nx A\r\rx B\nC\r';
  assert.equal(checklistEntries(mixed)[2].kind, 'gap');
  assert.equal(reapplyCheck(original, 1, false, mixed), '\uFEFFNote\r\nx A\r\rB\nC\r');
  assert.equal(uncheckAll(mixed), '\uFEFFNote\r\nA\r\rB\nC\r');
});

test('a context rename and a checklist append cannot create extra lines', () => {
  const c = { ...emptyCollection(), 'todo.txt': 'Call @work id:t1\nClient after:t1' };
  for (const ending of ['\n', '\r', '\r\n']) {
    assert.throws(() => renameContextTag(c, 'work', 'office' + ending + 'x Review'), /context/u);
    assert.throws(() => appendChecklistItem('A\n', 'Passport' + ending + 'x Keys'), /item/u);
  }
  assert.throws(() => renameContextTag(c, 'work', 'office desk'), /context/u);
  assert.equal(renameContextTag(c, 'work', 'office')['todo.txt'], 'Call @office id:t1\nClient after:t1');
});

test('copies a template unchecked while preserving the original file and its line endings', () => {
  const original = '\uFEFFx One\r\n\r\nTwo\r\n';
  const copy = templateCopy(original);
  assert.equal(copy, '\uFEFFOne\r\n\r\nTwo\r\n');
  assert.deepEqual(checklistItems(copy).map(({ checked }) => checked), [false, false]);
  assert.equal(checklistItems(original)[0].checked, true);
});

test('identifies the item that cannot be unchecked before producing a copy', () => {
  assert.throws(() => templateCopy('x Fine\r\n\r\nx x Example\r\n'), (error) => {
    assert.ok(error instanceof AmbiguousTemplateItemError);
    assert.deepEqual(error.item, { line: 2, text: 'x Example', checked: true });
    return true;
  });
  assert.throws(() => templateCopy('\uFEFFx x Example\n'), /line 1.*x Example/u);
});

test('reads, unchecks and reapplies a check on the first BOM-prefixed item', () => {
  const before = '\uFEFFx One\r\n\r\nTwo\r\n';
  const after = '\uFEFFOne\r\n\r\nTwo\r\n';
  assert.deepEqual(checklistEntries(before)[0], { kind: 'item', item: { line: 0, text: 'One', checked: true } });
  assert.equal(setChecked(before, 0, false), after);
  assert.equal(setChecked(after, 0, true), before);
  assert.equal(reapplyCheck(before, 0, false, before + 'Three\r\n'), after + 'Three\r\n');
  assert.deepEqual(checklistItems('\uFEFF\r\n'), []);
});

test('rejects unchecking an item whose text would still be checked or become blank', () => {
  for (const [body, itemText] of [['x x Example', 'x Example'], ['x ', ''], ['x  \t', ' \t']]) {
    const original = `\uFEFF${body}\r\n\r\nx One\r\n`;
    const assertItemError = (error) => {
      assert.ok(error instanceof UnrepresentableChecklistItemError);
      assert.deepEqual(error.item, { line: 0, text: itemText, checked: true });
      assert.match(error.message, /line 1 cannot be unchecked/u);
      return true;
    };
    assert.throws(() => setChecked(original, 0, false), assertItemError);
    assert.throws(() => uncheckAll(original), assertItemError);
    assert.throws(() => reapplyCheck(original, 0, false, original + 'New\r\n'), assertItemError);
    assert.throws(() => templateCopy(original), assertItemError);
    assert.throws(() => uncheckedTemplateText(original), assertItemError);
    assert.equal(setChecked(original, 0, true), original);
    assert.equal(setChecked(original, 2, false), `\uFEFF${body}\r\n\r\nOne\r\n`);
  }
});

test('unchecking keeps a literal FEFF inside the item or fails before it can become a BOM', () => {
  for (const body of ['\uFEFFx One', '\uFEFFOne', '\uFEFF']) {
    const original = 'x ' + body + '\r\nx Two\r\n';
    const check = (Type) => (error) => {
      assert.ok(error instanceof Type);
      assert.deepEqual(error.item, { line: 0, text: body, checked: true });
      return true;
    };
    assert.throws(() => setChecked(original, 0, false), check(UnrepresentableChecklistItemError));
    assert.throws(() => uncheckAll(original), check(UnrepresentableChecklistItemError));
    assert.throws(() => templateCopy(original), check(AmbiguousTemplateItemError));
    for (const prefix of ['\uFEFF', 'First\r\n', '\uFEFFFirst\r\n']) {
      const line = prefix.includes('First') ? 1 : 0;
      const text = prefix + original;
      for (const saved of [setChecked(text, line, false), uncheckAll(text), templateCopy(text)]) {
        assert.deepEqual(checklistItems(saved)[line], { line, text: body, checked: false });
        assert.ok(saved.startsWith(prefix + body + '\r\n'));
      }
    }
  }
});

test('saves an authored template without changing its BOM or the text of unchecked items', () => {
  const original = '\uFEFFx One\r\n\r\n x Example\r\nTwo\n';
  assert.equal(uncheckedTemplateText(original), '\uFEFFOne\r\n\r\n x Example\r\nTwo\n');
});

test('Weekly Review validates before creating a receipt and retries a verified reset safely', async () => {
  const review = { reset: true, run: 'test-review-run', path: 'checklists/review.txt' };
  const receiptPath = weeklyChecklistReceiptPath(review);
  const original = '\uFEFFx x Example\r\n\r\nx Inbox\r\n';
  let checklist = { text: original, etag: '"original"' };
  let receipt;
  const writes = [];
  const files = {
    async readText(path) {
      assert.equal(path, receiptPath);
      return receipt ? { status: 200, ...receipt } : { status: 404 };
    },
    async readChecklist(path) {
      assert.equal(path, review.path);
      return checklist;
    },
    async writeText(path, text, condition) {
      writes.push(path);
      if (path === receiptPath) {
        assert.deepEqual(condition, receipt ? { etag: receipt.etag } : { create: true });
        receipt = { text, etag: '"receipt"' };
        return { status: 200 };
      }
      assert.equal(path, review.path);
      assert.deepEqual(condition, { etag: checklist.etag });
      checklist = { text, etag: '"updated"' };
      throw new Error('Response lost after the checklist write');
    },
  };

  await assert.rejects(() => prepareWeeklyChecklist(files, review), /line 1.*x Example/u);
  assert.deepEqual(writes, []);
  assert.equal(checklist.text, original);
  assert.equal(receipt, undefined);

  receipt = { etag: '"legacy"', text: JSON.stringify({
    path: review.path, status: 'pending', source: checklist.etag, target: original.replace('x x Example', 'x Example'),
  }) };
  await assert.rejects(() => prepareWeeklyChecklist(files, review), /line 1.*x Example/u);
  assert.deepEqual(writes, []);
  assert.equal(checklist.text, original);
  assert.equal(receipt.etag, '"legacy"');

  receipt = undefined;
  checklist = { text: '\uFEFFExample\r\n\r\nx Inbox\r\n', etag: '"corrected"' };
  await assert.rejects(() => prepareWeeklyChecklist(files, review), /Response lost/u);
  assert.deepEqual(writes, [receiptPath, review.path]);
  assert.equal(checklist.text, '\uFEFFExample\r\n\r\nInbox\r\n');

  await prepareWeeklyChecklist(files, review);
  await prepareWeeklyChecklist(files, review);
  assert.deepEqual(writes, [receiptPath, review.path, receiptPath]);
  assert.deepEqual(JSON.parse(receipt.text), { path: review.path, status: 'done' });
});

test('retains the UTF-8 BOM when removing or replacing the first context', () => {
  const remove = new Set(['home']);
  assert.deepEqual(readContexts('\uFEFF@home\r\n@phone\r\n'), ['home', 'phone']);
  assert.equal(updateContextsText('\uFEFF@home\r\n@phone\r\n', [], remove), '\uFEFF@phone\r\n');
  assert.equal(updateContextsText('\uFEFF@home\r\n', [], remove), '\uFEFF');
  assert.equal(updateContextsText('\uFEFF@home\r\n', ['phone'], remove), '\uFEFF@phone\r\n');
});
