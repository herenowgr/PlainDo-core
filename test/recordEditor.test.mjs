// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canMoveRecordTo, draftActionContexts, draftRecordLine, editableFields, fieldValue, incompatibleFields, projectSuggestion, saveRecord,
} from '@plaindo/gtdtxt-core/editor';
import {
  attachmentPath, closeRecordChange, editExternalLocations, emptyCollection, externalLocation, externalLocationLink, readRecords,
  changeRecordFileLink, parseRecord, recordDueDate, recordEstimateMinutes,
} from '@plaindo/gtdtxt-core';

const today = '2026-12-11';

test('editing a task preserves international phone numbers and accepts mixed project names', () => {
  const raw = 'Call +30 210 1234567 +2027Plan id:t1';
  const base = { ...emptyCollection(), 'todo.txt': `Before  unchanged\r\n${raw}\nAfter   unchanged` };
  const source = readRecords(base)[1];
  const description = 'Call +30 210 1234567 or +441234567890';
  assert.deepEqual(source.record.projects, ['2027Plan']);
  assert.equal(source.record.description, 'Call +30 210 1234567');
  const edited = draftRecordLine(raw, description, {}, undefined, 'todo.txt');
  const saved = saveRecord(base, { source, destination: 'todo.txt', raw: edited });
  assert.equal(saved['todo.txt'], `Before  unchanged\r\n${raw} or +441234567890\nAfter   unchanged`);
  const updated = readRecords(saved)[1].record;
  assert.equal(updated.description, description);
  assert.deepEqual(updated.projects, ['2027Plan']);
  assert.throws(() => draftRecordLine(raw, source.record.description, { projects: '30' }), { field: 'projects' });
  assert.equal(projectSuggestion('30'), '');
  assert.equal(projectSuggestion('2027 Plan'), '2027_plan');
});

test('shortening a description preserves repeated metadata and its order among retained words', () => {
  const before = 'est:20m due:2026-12-30 url:https://a.test custom:first @home';
  const after = 'est:30m due:2027-01-10 url:https://b.test custom:second @work';
  const original = 'Draft upcoming ' + before + ' report ' + after + ' now';
  const base = { ...emptyCollection(), 'todo.txt': original };
  const [source] = readRecords(base);
  for (const title of ['report now', 'Review report now', 'now', 'New title']) {
    const raw = draftRecordLine(original, title, {}, undefined, 'todo.txt');
    const [saved] = readRecords(saveRecord(base, { source, destination: 'todo.txt', raw }));
    assert.equal(saved.record.description, title);
    assert.deepEqual(saved.record.metadata, source.record.metadata);
    assert.deepEqual(saved.record.contexts, source.record.contexts);
    assert.equal(recordEstimateMinutes(saved), 20);
    assert.equal(recordDueDate(saved), undefined);
    if (title === 'report now') assert.equal(raw, before + ' report ' + after + ' now');
  }
});

test('linking a file to a literal x keeps the item open', () => {
  for (const raw of [changeRecordFileLink('x', 'files/note.txt', 'link'), editExternalLocations('x', [], ['/mnt/note.txt'])]) {
    const record = parseRecord(raw);
    assert.equal(record.status, 'open');
    assert.equal(record.description, 'x');
    assert.equal(record.metadata.length, 1);
  }
});

test('external paths round-trip independently of the current platform', () => {
  assert.equal(externalLocationLink('D:\\Folder One\\ιδέες%20.pdf'), 'D:/Folder%20One/ιδέες%2520.pdf');
  assert.equal(externalLocation('D:/Folder%20One/ιδέες%2520.pdf'), 'D:/Folder One/ιδέες%20.pdf');
  assert.equal(externalLocationLink('/mnt/Shared/50% complete '), '/mnt/Shared/50%25%20complete%20');
  assert.equal(externalLocation('/mnt/Shared/50%25%20complete%20'), '/mnt/Shared/50% complete ');
  assert.equal(externalLocation('/mnt/50%off.pdf'), '/mnt/50%off.pdf');
  for (const value of ['relative/file', 'D:relative', 'D:%5cFolder', 'content://sample/Document', '/mnt/%00']) {
    assert.equal(externalLocation(value), undefined);
  }
  assert.equal(externalLocationLink('relative/file'), undefined);
  assert.equal(attachmentPath('D:/Folder%20One'), undefined);
});

test('external link edits and recurrence preserve other links and surrounding records', () => {
  const raw = 'Review  path:D:/One  url:https://example.test/a file:files/notes.txt path:missing path:D:/One rec:1w  ';
  const encoded = externalLocationLink('/mnt/50% done');
  const edited = editExternalLocations(raw, [2], [encoded]);
  const expected = 'Review  path:D:/One  url:https://example.test/a file:files/notes.txt path:missing rec:1w path:/mnt/50%25%20done  ';
  assert.equal(edited, expected);
  assert.throws(() => editExternalLocations(raw, [], ['relative']), /encoded absolute path/u);
  assert.throws(() => editExternalLocations(raw, [], ['D:/a path:D:/injected']), /encoded absolute path/u);
  const base = { ...emptyCollection(), 'todo.txt': `\uFEFFBefore  unchanged\r\n${raw}\nAfter   unchanged` };
  const item = readRecords(base)[1];
  const saved = saveRecord(base, { source: item, destination: 'todo.txt', raw: edited });
  assert.equal(saved['todo.txt'], `\uFEFFBefore  unchanged\r\n${expected}\nAfter   unchanged`);
  const source = readRecords(saved)[1];
  const updated = draftRecordLine(source.raw, 'Review notes', {}, undefined, 'todo.txt');
  const renamed = saveRecord(saved, { source, destination: 'todo.txt', raw: updated });
  const recurring = readRecords(renamed)[1];
  const { collection, proof } = closeRecordChange(renamed, recurring, { outcome: 'completed', date: today });
  const linkTokens = 'path:D:/One  url:https://example.test/a file:files/notes.txt path:missing';
  for (const line of [collection['done.txt'], proof?.next[0]]) {
    assert.ok(line?.includes(linkTokens));
    assert.ok(line.includes('path:/mnt/50%25%20done'));
  }
});

test('deferring a project keeps its identity and linked records without closing it', () => {
  const project = '2026-12-11 Renovate kitchen +kitchen id:k1 after:upstream custom:keep';
  const action = '2026-12-11 Choose tiles +kitchen id:a1';
  const waiting = '2026-12-11 Receive samples +kitchen who:Nikos';
  const base = { ...emptyCollection(), 'projects.txt': project, 'todo.txt': action, 'waitingfor.txt': waiting };
  const source = readRecords(base).find(({file}) => file === 'projects.txt');
  assert.equal(canMoveRecordTo('projects.txt', 'somedaymaybe.txt'), true);
  assert.equal(canMoveRecordTo('projects.txt', 'inbox.txt'), false);
  assert.throws(() => saveRecord(base, { source, destination: 'somedaymaybe.txt', raw: project }), /Confirm removal/u);

  const deferred = saveRecord(base, { source, destination: 'somedaymaybe.txt', raw: project, removeIncompatible: true });
  const raw = '2026-12-11 Renovate kitchen +kitchen id:k1 custom:keep';
  assert.deepEqual(deferred, { ...base, 'projects.txt': '', 'somedaymaybe.txt': raw });
  const saved = readRecords(deferred).find(({file}) => file === 'somedaymaybe.txt');
  assert.deepEqual(saveRecord(deferred, { source: saved, destination: 'projects.txt', raw }), { ...base, 'projects.txt': raw });
});

test('project editor round-trips multiple file links, including checklists', () => {
  const original = '2026-12-11 Plan Athens +athens file:files/brief.pdf';
  const base = { ...emptyCollection(), 'projects.txt': original };
  const [source] = readRecords(base);
  assert.ok(editableFields['projects.txt'].includes('file'));
  const links = 'files/brief.pdf\nchecklists/packing.txt\nfiles/Travel plan.pdf';
  const raw = draftRecordLine(original, source.record.description, { file: links });
  const collection = saveRecord(base, { source, destination: 'projects.txt', raw });
  assert.match(collection['projects.txt'], /file:checklists\/packing\.txt file:files\/Travel%20plan\.pdf/u);
  const [saved] = readRecords(collection);
  assert.equal(fieldValue(saved.record, 'file'), links);
  assert.deepEqual(saved.record.projects, ['athens']);
});

test('file fields round-trip literal percent sequences while retaining existing link tokens', () => {
  const original = '2026-12-11 Plan Athens +athens file:files/Travel%2dnotes.pdf';
  const [source] = readRecords({ ...emptyCollection(), 'projects.txt': original });
  const links = 'files/Travel-notes.pdf\nfiles/Plan%41 notes.pdf';
  const raw = draftRecordLine(original, source.record.description, { file: links });
  assert.match(raw, /file:files\/Travel%2dnotes\.pdf file:files\/Plan%2541%20notes\.pdf/u);
  const [updated] = readRecords({ ...emptyCollection(), 'projects.txt': raw });
  assert.equal(fieldValue(updated.record, 'file'), links);
  assert.deepEqual(updated.record.metadata.filter(({ key }) => key === 'file').map(({ value }) => attachmentPath(value)),
    links.split('\n'));
});

test('links actions to projects while keeping Inbox clarification available', () => {
  const raw = 'Prepare the kitchen +kitchen';
  const base = { ...emptyCollection(), 'inbox.txt': raw, 'todo.txt': raw, 'waitingfor.txt': raw };
  const [inbox, action, waiting] = readRecords(base);
  for (const source of [action, waiting]) {
    assert.equal(canMoveRecordTo(source.file, 'projects.txt'), false);
    assert.throws(() => saveRecord(base, { source, destination: 'projects.txt', raw }), /link this item to a project/);
    const linked = saveRecord(base, { source, destination: source.file, raw: raw.replace('+kitchen', '+renovation') });
    assert.equal(linked[source.file], 'Prepare the kitchen +renovation');
  }
  assert.equal(canMoveRecordTo(inbox.file, 'projects.txt'), true);
  const clarified = saveRecord(base, { source: inbox, destination: 'projects.txt', raw });
  assert.equal(clarified['inbox.txt'], '');
  assert.equal(clarified['projects.txt'], raw);
});

test('preserves imported energy contexts unless explicitly replaced or cleared', () => {
  const raw = 'Review notes  @lowenergy @computer @highenergy @LowEnergy @@lowenergy @lowenergy id:note custom:a:b';
  const base = { ...emptyCollection(), 'todo.txt': `Keep  me\r\n${raw}\nKeep  this too` };
  const source = readRecords(base)[1];
  const { contexts, description } = source.record;
  const edit = (title, editedContexts, energy) => draftRecordLine(raw, title, {
    contexts: draftActionContexts(contexts, editedContexts, energy),
  });
  assert.equal(edit(description), raw);
  const renamed = saveRecord(base, { source, destination: 'todo.txt', raw: edit('Read notes') });
  assert.equal(renamed['todo.txt'],
    'Keep  me\r\nRead notes  @lowenergy @computer @highenergy @LowEnergy @@lowenergy @lowenergy id:note custom:a:b\nKeep  this too');
  assert.equal(edit(description, '@phone @LowEnergy @@lowenergy'),
    'Review notes  @lowenergy @highenergy @LowEnergy @@lowenergy @lowenergy @phone id:note custom:a:b');
  assert.equal(edit(description, undefined, 'mediumenergy'),
    'Review notes @computer @LowEnergy @@lowenergy @mediumenergy id:note custom:a:b');
  assert.equal(edit(description, undefined, ''), 'Review notes @computer @LowEnergy @@lowenergy id:note custom:a:b');
  assert.throws(() => edit(description, '@phone @lowenergy'), /Choose an energy level/);
});

test('creates only selected project drafts with the action in one logical edit', () => {
  const base = { ...emptyCollection(), 'projects.txt': 'Existing outcome +existing', 'todo.txt': 'Original +legacy' };
  const source = readRecords(base).find(({ file }) => file === 'todo.txt');
  const options = {
    destination: 'todo.txt',
    source,
    raw: 'Updated +new',
    newProjects: ['Finish the new outcome +new', 'Discard this draft +unused'],
  };
  const result = saveRecord(base, options);
  assert.equal(result['todo.txt'], options.raw);
  assert.equal(result['projects.txt'], 'Existing outcome +existing\nFinish the new outcome +new');
  assert.throws(() => saveRecord(base, {
    ...options, raw: 'Updated +existing', newProjects: ['Finish the new outcome +new', 'Duplicate +existing'],
  }), /already in use/);
  assert.equal(base['todo.txt'], 'Original +legacy');
  assert.equal(base['projects.txt'], 'Existing outcome +existing');
});

test('moves to Waiting For with optional fields and keeps identity and repeated links', () => {
  const raw = '2026-12-09 Request a quote +kitchen id:8 extra:a:b url:https://a.example url:https://b.example';
  const base = { ...emptyCollection(), 'inbox.txt': `Keep me\r\n${raw}\n` };
  const source = readRecords(base)[1];
  const candidate = draftRecordLine(raw, source.record.description, {
    projects: 'kitchen', who: 'Anna', due: '2026-12-12',
  });
  const result = saveRecord(base, { source, destination: 'waitingfor.txt', raw: candidate });
  assert.equal(base['waitingfor.txt'], '');
  assert.equal(result['inbox.txt'], 'Keep me\r\n');
  assert.equal(result['waitingfor.txt'], `${raw} who:Anna due:2026-12-12`);
  assert.throws(() => saveRecord(base, {
    source, destination: 'waitingfor.txt', raw: candidate.replace('id:8', 'id:9'),
  }), /existing record ID/);
});

test('requires a valid Ticklers date and confirms removing incompatible fields', () => {
  const base = { ...emptyCollection(), 'waitingfor.txt': '2026-12-09 Request a quote id:8 who:Anna' };
  const [source] = readRecords(base);
  assert.deepEqual(incompatibleFields(source.record, 'ticklers.txt'), [{ key: 'who', value: 'Anna' }]);
  const move = (raw, removeIncompatible) => saveRecord(base, {
    source, destination: 'ticklers.txt', raw, removeIncompatible,
  });
  assert.throws(() => move(source.raw, true), /reminder date/);
  assert.throws(() => move(`${source.raw} t:2026-02-31`, true), /valid start date/);
  assert.throws(() => move(`${source.raw} t:2026-12-20`, false), /Confirm removal/);
  const result = move(`${source.raw} t:2026-12-20`, true);
  assert.equal(result['waitingfor.txt'], '');
  assert.equal(result['ticklers.txt'], '2026-12-09 Request a quote id:8 t:2026-12-20');
});

test('creates a project and Horizon, and edits plain text without rewriting nearby lines', () => {
  const project = projectSuggestion('Κουζίνα έτοιμη');
  assert.equal(project, 'κουζίνα_έτοιμη');
  const base = saveRecord(emptyCollection(), {
    destination: 'projects.txt', raw: draftRecordLine('', 'Κουζίνα έτοιμη', { projects: project }, today),
  });
  assert.match(base['projects.txt'], /\+κουζίνα_έτοιμη$/u);
  assert.throws(() => saveRecord(base, { destination: 'horizons.txt', raw: 'A new perspective h:7' }), /2 to 5/);
  assert.throws(() => saveRecord(base, { destination: 'horizons.txt', raw: 'A new perspective' }), /Select a horizon/);
  const withHorizon = saveRecord(base, {
    destination: 'horizons.txt', raw: draftRecordLine('', 'A new perspective', { h: '5' }, today),
  });
  const fixture = { ...withHorizon, 'reference.txt': '\uFEFFkeep  one\r\n2026-12-01 Edit this custom:a:b\nkeep  two' };
  const source = readRecords(fixture).find(({ raw }) => raw.includes('Edit this'));
  const edited = saveRecord(fixture, {
    destination: 'reference.txt', source, raw: '2026-12-01 Edited custom:a:b file:notes/a.txt file:notes/b.txt',
  });
  assert.equal(edited['reference.txt'], '\uFEFFkeep  one\r\n2026-12-01 Edited custom:a:b file:notes/a.txt file:notes/b.txt\nkeep  two');
});

test('renames project memberships in active files and validates changed relationships', () => {
  const base = {
    ...emptyCollection(),
    'projects.txt': 'Outcome +old',
    'todo.txt': 'First  +old id:t1\r\nSecond after:t1 id:t2',
    'waitingfor.txt': 'Wait +old +another',
    'done.txt': 'x Closed +old',
  };
  const records = readRecords(base);
  const source = records.find(({ file }) => file === 'projects.txt');
  const renamed = saveRecord(base, { source, destination: 'projects.txt', raw: 'Outcome +new' });
  assert.equal(renamed['todo.txt'], 'First  +new id:t1\r\nSecond after:t1 id:t2');
  assert.equal(renamed['waitingfor.txt'], 'Wait +new +another');
  assert.equal(renamed['done.txt'], 'x Closed +old');
  const action = records.find(({ raw }) => raw.startsWith('First'));
  assert.throws(() => saveRecord(base, {
    source: action, destination: 'todo.txt', raw: `${action.raw} after:t2`,
  }), /cycle/);
});

test('a shifted record can be edited but a synchronized content change is preserved', () => {
  const raw = 'Walk the dog id:walk';
  const source = { file: 'todo.txt', line: 0, raw };
  const shifted = { ...emptyCollection(), 'todo.txt': `\uFEFFKeep  spaces\r\n${raw}\nKeep   last` };
  const edited = saveRecord(shifted, { source, destination: 'todo.txt', raw: 'Walk in the park id:walk' });
  assert.equal(edited['todo.txt'], '\uFEFFKeep  spaces\r\nWalk in the park id:walk\nKeep   last');

  const synchronized = { ...shifted, 'todo.txt': shifted['todo.txt'].replace(raw, 'Walk after lunch id:walk') };
  assert.throws(() => saveRecord(synchronized, { source, destination: 'todo.txt', raw: 'Walk in the park id:walk' }),
    /changed on another device/u);
  assert.equal(synchronized['todo.txt'], '\uFEFFKeep  spaces\r\nWalk after lunch id:walk\nKeep   last');
});

test('requires open child relationships to be resolved before moving their parent out of Actions', () => {
  const base = { ...emptyCollection(), 'todo.txt': 'Parent id:t1\nChild id:t2 parent:t1' };
  const [parent, child] = readRecords(base);
  assert.throws(() => saveRecord(base, {
    source: parent, destination: 'waitingfor.txt', raw: parent.raw,
  }), /Resolve the open subtask/);
  const moved = saveRecord(base, {
    source: child, destination: 'waitingfor.txt', raw: child.raw, removeIncompatible: true,
  });
  assert.equal(moved['waitingfor.txt'], 'Child id:t2');
  assert.equal(moved['todo.txt'], 'Parent id:t1\n');
});

test('rejects project records with multiple project tags', () => {
  assert.throws(() => saveRecord(emptyCollection(), {
    destination: 'projects.txt', raw: 'Plan +one +two',
  }), /exactly one project tag/);
});
