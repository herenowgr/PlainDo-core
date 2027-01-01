# @plaindo/dav-core

**Calendars and files on a CalDAV or WebDAV server, from JavaScript or TypeScript.** Give it an address and a Fetch function. It finds the calendars, reads and writes events, keeps an offline copy in sync, and manages files in WebDAV folders.

The package works on its own. It does not need GTD.txt or the PlainDo app.

[CalDAV features](#caldav-calendars) · [WebDAV features](#webdav-files) · [Install](#install) · [Examples](#read-a-calendar) · [Limits](#what-it-does-not-do) · [Technical details](#technical-details)

## What it supports

### CalDAV calendars

| Feature | What you get | Functions |
| --- | --- | --- |
| **Discovery** | All event calendars of an account, from a server, account or calendar address. It follows redirects and `/.well-known/caldav`, and reads the name, color and access rights. | `discoverCalendars` |
| **Read events** | A whole calendar or one event. One damaged event does not hide the rest: it is reported in `incomplete`. | `fetchCalendarEvents`, `readCalendarEvent` |
| **Fast sync** | Only what changed since last time, when the server supports it. Otherwise it compares versions, and downloads everything only when needed. | `fetchCalendarChanges`, `calendarVersion` |
| **Create, edit, delete** | Every change to an existing event checks its version first. A create whose reply was lost is recognized and not repeated. | `newCalendarEvent`, `editCalendarEvent`, `createCalendarEvent`, `changeCalendarEvent` |
| **Repeating events** | Shows each occurrence in a date range. Edit or delete the whole series or a single occurrence. | `calendarOccurrences`, `editCalendarEvent` |
| **Times** | All-day, floating and time zone events, several days long or with no duration. Handles clock changes and zones defined by the event. | `calendarInstant`, `parseCalendar` |
| **Reminders** | Up to three per event, in minutes before the start. | `calendarReminderEntries` |
| **Offline work** | A local copy and a queue of changes that are sent later. The queue survives a restart if your store does. | `queueCalendarEvent`, `syncCalendarCache`, `visibleCalendarEvents` |
| **Conflicts** | When two devices change different parts of the same event, such as the title on one and the place on the other, or different occurrences of a series, the changes are merged on their own. When they change the same part, both versions are kept until the person chooses one. | `resolveCalendarConflict` |
| **Move an event** | To another calendar or account. The original is deleted only after the copy is confirmed. Pass `rememberRemoval` to detect when another device already moved or deleted the original. | `canMoveCalendarEvent`, `syncCalendarMove`, `removeMovedEvent` |
| **Several accounts** | One combined view, with colors and a default calendar. | `combineCalendarAccounts`, `mergeDiscoveredCalendars` |
| **Busy servers** | Reads `Retry-After` on HTTP 429 and 503, stops, and tells you when to try again. | `CalDavError.retryAt`, `parseCalDavRetryAt` |

### WebDAV files

All of these are methods of `createDavClient(address, options)`.

| Method | What it does |
| --- | --- |
| `list(folder)` | Lists the files and folders directly inside a folder, with their versions |
| `stat(url)` | Tells you if an address is a file or a folder, and its version |
| `get(url)`, `head(url)` | Read a file, or only its headers. You get the original Fetch response, so large and binary files can be streamed. |
| `create(url, body, type)` | Creates a file, only if there is none with that name |
| `update(url, body, type, etag)` | Replaces a file, only if it is still the version you read |
| `remove(url, etag)` | Deletes a file, only if it is still the version you read |
| `makeCollection(url)` | Creates a folder |

## Install

Save the archive from [GitHub Releases](https://github.com/herenowgr/PlainDo-core/releases) in your project directory. Substitute its version for the local example below.

```sh
npm install ./plaindo-dav-core-0.1.15.tgz
```

Requires Node.js 22.18 or later in the Node 22 line, or Node.js 24 or later when used from Node.

## Read a calendar

```js
import { calendarOccurrences, createDavClient, discoverCalendars, fetchCalendarEvents } from '@plaindo/dav-core';

const endpoint = 'https://dav.example.com/';
const dav = createDavClient(endpoint, {
  fetch: globalThis.fetch,
  headers: { Authorization: process.env.DAV_AUTHORIZATION },
});

const [calendar] = await discoverCalendars(endpoint, dav.calendarTransport);
const events = await fetchCalendarEvents(dav.eventTransport, calendar.url);

for (const event of events) {
  for (const item of calendarOccurrences(event, '2027-01-01', '2027-01-31')) {
    console.log(item.date, item.time, item.title);
  }
}
```

## Create an event

This continues the example above.

```js
import { createCalendarEvent, emptyEventDraft, newCalendarEvent } from '@plaindo/dav-core';

const id = crypto.randomUUID();
const draft = { ...emptyEventDraft('2027-01-10', calendar.url), title: 'Dentist', start: '09:00', end: '09:30', alarm: '15' };
await createCalendarEvent(dav.eventTransport, calendar.url, id, newCalendarEvent(draft, id));
```

Keep the `id` until you know the result. If you try again with the same `id`, the event is not created twice.

## Keep a calendar in sync

`syncCalendarCache` sends the changes that wait in the queue, then brings what is new. You provide a store with two functions, `read()` and `update(edit)`, over a file, a database or memory.

```js
import { calendarVersion, fetchCalendarChanges, fetchCalendarEvents, syncCalendarCache } from '@plaindo/dav-core';

const problems = await syncCalendarCache(
  store, account, dav.eventTransport, fetchCalendarEvents, calendarVersion,
  undefined, undefined, undefined, undefined, undefined, fetchCalendarChanges,
);
```

`account` holds the calendars from `discoverCalendars`. The result is a list of messages to show, and an empty list means that all went well. Save the store atomically: a change must be on disk before `update` resolves, because the queue uses it to recover after a crash.

## Update a file safely

In a disposable WebDAV collection, create `note.txt` containing `Draft` and one LF newline. Set `DAV_COLLECTION_URL` to the collection's HTTPS URL with a trailing slash. Supply `DAV_AUTHORIZATION` through the host environment if the server requires authorization. Save this example as `webdav.mjs` and run `node webdav.mjs`.

```js
import { createDavClient, isStrongEtag } from '@plaindo/dav-core';

const endpoint = process.env.DAV_COLLECTION_URL;
if (!endpoint?.startsWith('https://') || !endpoint.endsWith('/')) {
  throw new Error('Set DAV_COLLECTION_URL to an HTTPS collection URL ending in /.');
}
const authorization = process.env.DAV_AUTHORIZATION;
const dav = createDavClient(endpoint, {
  fetch: globalThis.fetch,
  headers: authorization ? { Authorization: authorization } : undefined,
});

const url = new URL('note.txt', endpoint).href;
const members = await dav.list(endpoint);
if (!members.some((entry) => entry.url === url && !entry.collection)) {
  throw new Error('The sample note was not found.');
}

const read = await dav.get(url);
if (!read.ok) throw new Error(`Read failed (HTTP ${read.status}).`);
const etag = read.headers.get('ETag');
if ((await read.text()) !== 'Draft\n' || !isStrongEtag(etag)) {
  throw new Error('The note changed or has no strong ETag.');
}

const write = await dav.update(url, 'Ready\n', 'text/plain; charset=utf-8', etag);
await write.body?.cancel();
if (write.status === 412) throw new Error('The note changed. Read it again before retrying.');
if (!write.ok) throw new Error(`Update failed (HTTP ${write.status}).`);
```

The ETag comes from the same response as the text being edited. If the write response is lost, read the note again and compare the current content before deciding whether to retry.

### Migrating a DAV-only client from 0.1.8

In 0.1.12, you can check conditional writes and recover from uncertain PUT responses. Import `probeDavWrites` and `verifyDavPut` from `@plaindo/dav-core`. Keep your Fetch function, account, approval checks, pending operations and backup policy in the host.

Before enabling writes, call `await probeDavWrites(dav, collectionUrl)` in a dedicated writable collection. This creates a randomly named file, checks two equal-length contents with distinct strong versions, then tests stale updates and duplicate creation. It only attempts conditional cleanup after confirmed creation and a fresh matching read. Inspect `cleaned` and the generated `url` if a check stops early. Never automatically delete a leftover file.

| Probe state | Next step |
| --- | --- |
| `compatible` | The tested PUT conditions held. This does not certify MOVE, DELETE or future provider behavior. |
| `incompatible` | Keep writes disabled. The provider reused a version or accepted a forbidden write. |
| `refused` | Check authentication, permissions and method support before testing again. |
| `inconclusive` | Keep writes disabled. Resolve transport, version or response problems before a new test. |

For an uncertain PUT, keep the exact original bytes in your journal. Call `await verifyDavPut(dav, url, bytes, 'unknown')`. A `matched` result includes the strong `etag` from that GET. It establishes current content without attributing the write to a particular client. Do not send another PUT when the intended state is already present. On `different`, reconcile the current file with the approved version. On `missing`, recheck whether creation is still authorized. On `unverified`, retain the pending operation and retry the read when appropriate. For an explicit HTTP 412 pass `412` instead of `'unknown'`. The result is `precondition-failed` without any read or retry. Refresh before deciding on a new write. The helper never replays a mutation.

For direct CalDAV parsing, pass a report object as the fourth argument of `parseCalDavMultistatus(xml, base, false, report)`. A skipped address or failed property group sets `report.partial` to true. A genuinely empty multistatus leaves it unset. Strict address checking still throws when the third argument is true. Optional properties may legitimately be absent, so the caller decides how to present partial data.

Set `maxCalendarResponseBytes` in `createDavClient` to cap each decoded CalDAV GET, REPORT and PROPFIND body. The limit is inclusive and defaults to unlimited. A `CalendarResponseTooLarge` error includes `limit`, `status`, `etag` and `retryAfter`. A transport interruption propagates separately. WebDAV file streams remain under host control.

## What it does not do

- **Invitations.** Events with attendees are read-only, including a series with attendees on one occurrence. If the event becomes read-only while a change is queued, sync keeps both versions for review. The device version cannot overwrite a read-only event.
- **Tasks and journals.** `VTODO` and `VJOURNAL` entries on the server are left alone.
- **Moving a repeating event** to another calendar. You can edit it where it is.
- **Creating or deleting calendars**, and free/busy queries.
- **WebDAV `COPY`, `MOVE`, `LOCK` and `PROPPATCH`.**
- **Sign-in.** Your application adds the `Authorization` header or handles it in its own Fetch.
- **Servers that ignore `If-Match`.** The protection against overwriting depends on the server. An event without a strong version tag cannot be edited.

## Technical details

### Transport

`createDavClient` needs a `fetch` and accepts `headers`, an abort `signal` and `allowOrigin`. Requests go only to the origin of the address you gave. `allowOrigin` can approve more HTTPS origins, for services that keep calendars on another host of the same domain, such as iCloud. The host transport must honor the abort signal and manual redirects. Addresses with a user name, a password, a query or a fragment are refused.

`list` and `stat` throw `DavHttpError` with the HTTP status. The other file methods return the Fetch response, so check `response.ok` yourself.

### CalDAV protocol

- **Discovery:** the address itself first, then `/.well-known/caldav`, through `current-user-principal` and `calendar-home-set`. Access comes from `current-user-privilege-set`.
- **Sync:** `sync-collection` (RFC 6578) with paging, then `calendar-multiget` for up to 100 events at a time. When the server has no usable `sync-token`, Core compares the `sync-token` or CTag and falls back to `calendar-query`.
- **Full reads:** `fetchCalendarEvents` skips valid task-only resources. An invalid date, an invalid time or an end before the start marks a resource as incomplete. Sync keeps the last readable event and retries before advancing the calendar version. Equal start and end times are allowed. If a report contains a malformed task at a cached event's address, `syncCalendarCache` keeps the last saved event.
- **Versions:** when the server sends no strong ETag with an event, for example behind a compressing proxy, Core asks again with `calendar-multiget` and takes the contents and the version from the same reply.
- **Merging:** when an edit meets a newer version on the server, Core compares both with the last version it read. Changes to different properties, different occurrences or different excluded dates are combined and sent again, up to three times per sync. The same property changed on both sides, a schedule change against a change to one occurrence, and a delete against an edit go to conflict review. Calendars with their own write rules, such as the Android calendar provider, are never merged.
- **After a write:** the queue reads the event back and compares its meaning, because servers may reorder properties. Known Open-Xchange rewrites are accepted. A different result stays available for conflict review even when the PUT and GET return the same ETag. A newer local edit stays available for review if the original write is unconfirmed and the server has also changed.
- **XML:** answers are checked strictly with namespaces and a status per item. Malformed XML and DOCTYPE are refused.

### Calendar rules

- `calendarInstant(date, time, zone, calendar?)` turns a wall-clock time into a JavaScript `Date`. Pass the result of `parseCalendar` when the event has its own `VTIMEZONE`. For floating events and all-day boundaries, pass the zone you display.
- `syncCalendarMove` takes an optional sixth argument, `rememberRemoval(started)`, which saves whether this device has already asked the server to delete the original. Supply it to distinguish a lost deletion reply from a move or deletion on another device. `removeMovedEvent`, `attemptSourceChange` and `SourceAttempt` in `/events` do the same for your own move code.
- Direct writes reject invitations, tasks and journals before sending a change. Use `canMoveCalendarEvent` to decide whether to offer a move. `syncCalendarMove` checks eligibility again before copying a standalone event. Source and destination must have distinct event addresses, including on retries.
- A series that moves keeps its last occurrence. Individual changes follow the same shift in local time and keep their duration. For example, an occurrence edited to start 45 minutes later still starts 45 minutes later after the move. An all-day exception to a timed series, or the reverse, moves by whole dates.
- A timed `EventDraft` expresses both endpoints in the start zone, including the end date when a conversion crosses midnight. Editing only the title keeps the original calendar time properties.
- Repeating events with a timed `DTEND` keep their elapsed length across clock changes. For `DURATION`, weeks and days follow the local calendar. Hours, minutes and seconds count elapsed time. The same rules apply to explicit periods in `RDATE`. A nonexistent local start is refused on save and skipped during expansion, including explicit dates, without consuming `COUNT`. Imported `Etc/UTC` times and reminders use UTC even if the calendar omits the zone definition.
- Without a rule, the set begins with `DTSTART`. Additional `RDATE` periods keep their own end time. Exclusions and edits identify a zoned occurrence by its instant, including when one side uses UTC.
- The display uses hours and minutes. A timed occurrence also carries `startSecond` and `endSecond` when nonzero. An event ending after midnight belongs to the new day even if it ends in the first minute.
- Properties that Core does not edit stay in the event.

### Entry points

Import everything from `@plaindo/dav-core`, or only a part: `/calendar`, `/calendars`, `/discovery`, `/events`, `/offline`, `/moves` and `/etag`.

The package provides [types for the iCalendar objects used by the DAV API](ical.d.ts). A strict NodeNext project can use them with library checking enabled. Projects that also work directly with the full `ical.js` classes can opt into that library's declarations with `"customConditions": ["plaindo-source"]` in their TypeScript configuration. Both use the same runtime. The declarations in `ical.js` 2.2.1 itself have known errors under strict NodeNext checking.

### Dependencies

| Library | Used for | License |
| --- | --- | --- |
| `tsdav` 2.5.3 | DAV requests and conditional writes | MIT |
| `ical.js` 2.2.1 | iCalendar data and recurrence | MPL-2.0 |
| `timezones-ical-library` 3.2.0 | Time zone definitions | Apache-2.0 |
| `saxes` 6.0.0 | Strict XML parsing | ISC, [copy included](licenses/saxes-6.0.0.txt) |

The [equivalence review](https://github.com/herenowgr/PlainDo-core/blob/main/docs/dav-equivalence.md) compares Core with plain tsdav.

## License

[MIT](LICENSE).
