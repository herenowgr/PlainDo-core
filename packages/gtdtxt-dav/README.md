# @plaindo/gtdtxt-dav

Convert a [GTD.txt](https://github.com/herenowgr/GTD.txt) task to a CalDAV event or an event to a task. The library identifies task fields that an event cannot store.

**Confirm the copy before removing the original.** Your application records unfinished transfers so it can resume them.

It connects [`@plaindo/gtdtxt-core`](https://github.com/herenowgr/PlainDo-core/tree/main/packages/gtdtxt-core) for the lists and [`@plaindo/dav-core`](https://github.com/herenowgr/PlainDo-core/tree/main/packages/dav-core) for the calendars.

## What it supports

| Feature | What you get | Functions |
| --- | --- | --- |
| **Check first** | Whether a task can become an event, with the reason if it cannot | `transferableRecord` |
| **Show what will be lost** | Fields that a calendar event cannot keep, such as a context or a priority | `calendarFieldLoss` |
| **Task to event** | A draft with the title, the date and the web link | `eventDraftForRecord` |
| **Event to task** | Text with the title, schedule, place, notes and link. Words that look like tags are made harmless. | `listDraftForEvent` |
| **Confirm the copy** | Creates the event once, even after a lost reply, and reads it back | `confirmCalendarDestination`, `matchingRecord` |
| **Remove the original** | Only if it has not changed in the meantime. Pass `attempt` to detect when another device already moved or deleted it. | `removeVerifiedCalendarSource`, `checkRemovedRecord` |

An event can go to the Inbox, Actions, Someday / Maybe or Reference list (`transferListDestinations`).

## What it does not move

- **From lists:** projects, ticklers, archived items, items with subtasks or prerequisites, and items with attached files or `path:` links.
- **From Calendar:** check the occurrence with `isTransferableCalendarEvent` from `@plaindo/dav-core/calendar` before writing the list. A resource containing an event alongside a `VTODO` or `VJOURNAL` cannot be moved as a single event.
- **Your part:** the library does not ask for approval and does not remember unfinished moves. Your application does both.

## Install

Save all three archives from one [GitHub release](https://github.com/herenowgr/PlainDo-core/releases) in your project directory and install them together. Substitute their version for the local example below.

```sh
npm install ./plaindo-gtdtxt-core-0.1.15.tgz ./plaindo-dav-core-0.1.15.tgz ./plaindo-gtdtxt-dav-0.1.15.tgz
```

Requires Node.js 22.18 or later in the Node 22 line, or Node.js 24 or later when used from Node.

## Preview a task as an event

This example works in memory. It does not write to a list or a calendar.

```js
import { emptyCollection } from '@plaindo/gtdtxt-core';
import { calendarFieldLoss, eventDraftForRecord, transferableRecord } from '@plaindo/gtdtxt-dav';

const source = { file: 'todo.txt', raw: 'Call the library url:https://example.invalid/library' };
const collection = { ...emptyCollection(), [source.file]: source.raw + '\n' };
const item = transferableRecord(collection, source);
const draft = eventDraftForRecord(item, '2027-01-10', 'https://example.invalid/calendars/personal/');

console.log({ title: draft.title, date: draft.date, url: draft.url, fieldLoss: calendarFieldLoss(item) });
```

Show the draft and the lost fields to the person before you write anything.

## Technical details

### Checks and drafts

`transferableRecord` requires one open match for the source file and raw line. Keep its default validation unless the user approves omitting the supported task-only fields. Review the draft schedule before any write. The reverse helper, `listDraftForEvent`, returns description text from a calendar occurrence. When a title would read as a completion mark, a priority or a date at the start of a record, the text begins with `Event:`. A standalone `after:` becomes `after :` to keep it in the description. The caller chooses an allowed destination from `transferListDestinations` and constructs the GTD.txt record.

Both times and dates in the schedule use the event's start zone. For a duration that crosses a clock change, days follow the local calendar and hours, minutes and seconds measure elapsed time. The range keeps nonzero seconds, for example `10h00m10–10h00m50`. Pass `{ includeSchedule: false }` to omit the schedule. In either mode, words such as `re:+acme`, `with:@Ann` and `after:09:00` stay in the description. HTTP and HTTPS addresses, phone numbers such as `+30210` and text such as `h:2` stay intact.

`calendarFieldLoss` includes the original creation date, even if the date is invalid. The preview keeps the estimate's unit (`2h` or `30m`) and shows spaces in names stored with underscores (`who:Mary_Smith` appears as `Mary Smith`). Records with external `path:` links cannot move to Calendar because an event cannot keep those links. `calendarFieldLoss` reports them and `transferableRecord` leaves the source available for correction, even when other task-only fields can be omitted.

### Confirm a transfer

- **Task to event.** Keep the operation ID and intended resource in the caller's journal. Read the destination and pass that result to `confirmCalendarDestination`. If it is absent, the helper creates and rereads the event using the same operation ID. It confirms the intended calendar data. The caller must then recheck the original list record and version before conditionally removing it.
- **Event to task.** Write and reread the target list. `matchingRecord` checks for the exact raw line and rejects ambiguous duplicates. The caller must also establish that the confirmed write belongs to this transfer. After that, pass the saved source ETag and a fresh event read to `removeVerifiedCalendarSource`. An event whose contents changed is preserved. When only the ETag changed and the contents match the saved source, the helper deletes with the current ETag. The helper confirms absence after deletion. Pass the optional fifth argument, `attempt`, to detect a move or deletion on another device.

Keep the source when destination verification fails. Resume or resolve an incomplete transfer through the caller's journal rather than creating a second operation.

## License

[MIT](LICENSE).
