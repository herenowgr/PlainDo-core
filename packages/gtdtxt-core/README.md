# @plaindo/gtdtxt-core

**Your tasks are lines in text files. This library understands them.** It reads a [GTD.txt](https://github.com/herenowgr/GTD.txt) collection, tells you what can be done now, and makes changes without touching the lines around them.

A task looks like this:

```text
(A) 2027-01-04 Call the venue +workshop @phone due:2027-01-12 est:15m
```

It has no dependencies and does not open files. You give it the text and you store the result, so it runs in Node.js, in a browser and in a mobile app.

[Features](#what-it-supports) · [Install](#install) · [Examples](#add-a-task-and-find-what-is-next) · [Technical details](#technical-details)

## What it supports

| Feature | What you get | Functions |
| --- | --- | --- |
| **All nine lists** | Inbox, Actions, Projects, Waiting For, Someday / Maybe, Ticklers, Reference, Horizons and Archive, and the optional `contexts.txt` | `emptyCollection`, `readRecords`, `parseRecord` |
| **Next actions** | What is available today. For the rest, the reason: a start date, a prerequisite, an open subtask or a waiting project. | `actionViews`, `projectDetails` |
| **Add and edit** | Checks a task before it is saved and says which field has a problem. Moves tasks between lists. | `saveRecord`, `draftRecordLine`, `FieldError` |
| **Complete and cancel** | With subtasks and projects. You can show the consequences first. | `closureImpact`, `closeRecordChange` |
| **Repeating tasks** | Every few days, weeks, months or years, from the completion or from the schedule | `parseRecurrence`, `closeRecordChange` |
| **Archive and restore** | Closed tasks go to `done.txt` by default and can come back to the list they came from | `archiveClosedRecord`, `restoreRecord` |
| **Delete** | Shows what refers to the task before you delete it | `deletionImpact`, `deleteRecord` |
| **Links between tasks** | Parents, prerequisites, projects and horizons, with warnings for loops and missing items | `dependencyIds`, `horizonLinks`, `indexIdentities` |
| **Search, filter, sort** | By text, context, project, priority, due date, time and energy. Search ignores accents and case. | `selectViewRows`, `foldSearchText` |
| **Ticklers** | Bring an item back to the Inbox on its day | `activateTicklers` |
| **Checklists** | Read, check and uncheck items, and make copies from templates | `@plaindo/gtdtxt-core/models/checklists` |
| **Weekly Review** | Recognizes the weekly task and prepares its checklist | `weeklyReview`, `prepareWeeklyChecklist` |
| **Contexts** | Reads and updates saved contexts, and renames one in every list | `readContexts`, `renameContextTag` |
| **Files and links** | Links to files inside the collection, web addresses and folders elsewhere on the computer | `attachmentPath`, `externalLocation`, `changeRecordFileLink` |

## Install

Save the archive from [GitHub Releases](https://github.com/herenowgr/PlainDo-core/releases) in your project directory. Substitute its version for the local example below.

```sh
npm install ./plaindo-gtdtxt-core-0.1.15.tgz
```

Requires Node.js 22.18 or later in the Node 22 line, or Node.js 24 or later when used from Node.

## Add a task and find what is next

```js
import { actionViews, emptyCollection, readRecords, saveRecord } from '@plaindo/gtdtxt-core';

// A collection is an object with the text of each list.
let lists = { ...emptyCollection(), 'todo.txt': 'Pay the rent t:2099-01-01\n' };
lists = saveRecord(lists, { destination: 'todo.txt', raw: 'Call the library @phone' });

const { all, next } = actionViews(readRecords(lists), '2027-01-10');
for (const task of next) console.log('Now:', task.record.description);
for (const task of all) if (task.reason) console.log('Later:', task.record.description, '-', task.reason);

console.log(lists['todo.txt']); // Save this text to todo.txt
```

`saveRecord` does not change the collection you pass. It returns a new one.

## Complete a task

This continues the example above.

```js
import { closeRecordChange } from '@plaindo/gtdtxt-core';

const [task] = next;
const change = closeRecordChange(lists, task, { outcome: 'completed', date: '2027-01-10' });
lists = change.collection;
```

By default, closure moves rows to `done.txt`. Pass `archiveCompleted: false` to append completed rows to their original list, after any new occurrences. Cancelled rows still move to `done.txt`.

## Technical details

### What happens to your text

- Lines you did not change keep their exact text, order and line endings, and a UTF-8 byte order mark stays in place.
- When a deletion puts a blank LF line immediately after a lone CR, Core writes the blank line with CRLF so both line breaks survive.
- When removing leading records would turn the next record's first `U+FEFF` into a byte order mark, Core keeps one line break before it.
- Editing the description keeps repeated fields in their original order. When a record named `x` needs an ID, Core puts the ID first so the item stays open.
- The parser preserves unknown fields and reports malformed fields it recognizes.
- The [GTD.txt grammar](https://github.com/herenowgr/GTD.txt/blob/main/GRAMMAR.md) defines how a line is read.

### Records

`indexIdentities(records)` provides two maps typed as read-only, `rowsById` for owner records and `fieldCounts` for the number of fields per ID. Both use first-seen ID order. A record with `id:t1 id:t1` contributes one owner row and two fields, and the ID remains ambiguous.

`saveRecord` accepts an open record. At the start of a file without a byte order mark it removes a leading `U+FEFF`, so that the record reads back the same. A bare `after:` or a malformed prerequisite ID blocks the action. Repeated `status:` fields set `statusWarning`.

When repairing a record with multiple IDs, keep any ID that other records still reference unless another record retains that ID. A restored project needs exactly one tag, unique among active projects. Pass a single nonempty name without whitespace to `renameContextTag` as the replacement.

### Deleting an area of focus

When open projects link to the selected area, `deletionImpact` includes their count in `areaLinks`. An absent count means zero. Show this count before asking for confirmation. Without confirmation, `deleteRecord` rejects the deletion. After confirmation, `deleteRecord(collection, selection, true)` removes the area and preserves each project's stored `area:` field. The links become inactive. Repeated, invalid or unresolved links do not count.

### External locations

Read external locations with `externalLocation(storedValue)` and encode a literal absolute path with `externalLocationLink(path)`. The reader decodes percent escapes once and returns `undefined` for invalid syntax. The host checks whether a decoded path is accessible. Keep the saved value when a location is invalid or unavailable. Use `editExternalLocations(raw, removedIndexes, addedValues)` to remove zero-based `path:` occurrences from one record and append encoded values. Existing `file:` links remain collection-relative.

### Record prefixes

Removing links and dates preserves the distinction between an open title starting with a literal `x` followed by a tab and a completed record starting with `x `. `restoreRecord` refuses a restore that would change the title or priority.

Removing a field can expose text that looks like a priority or date. For example, removing `after:t1` from `after:t1 (A) Flight` would turn part of the title into a priority. Core rejects that edit with a `FieldError` on `description`. Edit the line before retrying.

`activateTicklers` returns the updated `collection`, the original lines it `activated` and any `blocked` lines. If removing `t:` would turn title text into a date or priority, the original stays in Ticklers. Ask the person to edit those lines before trying again.

### Checklists

Checklist edits preserve LF, CRLF and lone CR endings, including mixtures in one file. `appendChecklistItem` accepts one nonblank line at a time.

`appendChecklistItem` rejects a first item starting with a literal `U+FEFF` in an empty file. In a file that already has a BOM, the literal character stays part of the item. Checking and unchecking preserve item text, line endings, and a leading UTF-8 BOM. When unchecking would leave a checked item, turn it into a blank line or make its first character a file BOM, the checklist API throws `UnrepresentableChecklistItemError`. Template copy and preparation throw its `AmbiguousTemplateItemError` subclass. Both classes are available from `@plaindo/gtdtxt-core/models/checklists`. The error's `item` contains the zero-based line index and item text. Generate the copy before writing the destination or linking the new file to a record. `updateContextsText` also preserves a leading UTF-8 BOM passed in the text.

### Repeating tasks and subtasks

`rec:1w` counts from the day you complete the task. `rec:+1w` counts from its scheduled date and keeps the distance between start and deadline.

When completing open subtasks together with their parent, `closeRecordChange` follows links between open actions and applies each completed action's recurrence independently. With a completion date, `closureImpact` exposes subtask choices and warnings in its optional `descendantRecurrence` array. Use each entry's title, line, and source text to present the choices. Pass the selected rule, project, or explicit `rule: null` through `closeRecordChange`'s `descendantRecurrence` option keyed by line. Use the same collection snapshot for preview and completion. `nextOccurrences` lists all new occurrences. The optional `proof` covers the selected action's successor for archive restore. Scheduled recurrence advances one interval from the scheduled date and preserves the distance between its start and deadline. Managed Weekly Review recognizes a scheduled interval of one week, including `+01w`, and retains the stored rule when it creates the next occurrence.

### Lists that could not be read

When filtering for available actions with `selectViewRows`, pass `{ unconfirmedLists }` as the fourth argument if some lists could not be read. The filter then applies the same prerequisite rules as `actionViews`.

### Entry points

The main import covers most uses. Smaller ones are available for models, the parser, rules, the serializer and writing, for example `@plaindo/gtdtxt-core/parser/tokens`. The `exports` field of `package.json` has the full list.

## License

[MIT](LICENSE).
