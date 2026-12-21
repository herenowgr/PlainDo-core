<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/plaindo-horizontal-dark.png">
    <img src="assets/readme/plaindo-horizontal-light.png" alt="PlainDo" width="316">
  </picture>
</p>

<h1 align="center">PlainDo Core</h1>

<p align="center">
  <strong>Tasks in plain text. Calendars and files on your own server. Three TypeScript libraries that keep them safe.</strong>
</p>

<p align="center">
  <a href="#what-you-can-build">What you can build</a> ·
  <a href="#install">Install</a> ·
  <a href="https://github.com/herenowgr/PlainDo-core/releases">Releases</a> ·
  <a href="https://plaindo.eu">PlainDo website</a>
</p>

PlainDo Core is the engine inside the [PlainDo app](https://github.com/herenowgr/PlainDo) and [PlainDo-MCP](https://github.com/herenowgr/PlainDo-MCP). It reads and writes task lists that are ordinary text files, works with calendars over CalDAV, and stores files over WebDAV. You can use it in your own project, with or without PlainDo.

**It is careful with other people's data.** It changes only the lines and events you ask it to change, notices when someone else got there first, and does not overwrite their work.

## Three packages

| Package | In plain words | Use it when |
| --- | --- | --- |
| [**`@plaindo/gtdtxt-core`**](packages/gtdtxt-core/README.md) | Understands [GTD.txt](https://github.com/herenowgr/GTD.txt) lists: tasks, projects, waiting items, ticklers and the rest | You work with GTD.txt files |
| [**`@plaindo/dav-core`**](packages/dav-core/README.md) | Talks to CalDAV calendars and WebDAV folders | You need calendars or files on a server. It knows nothing about GTD.txt and works on its own. |
| [**`@plaindo/gtdtxt-dav`**](packages/gtdtxt-dav/README.md) | Turns a task into a calendar event, and back | You use both and want to move items between them |

## What you can build

### With task lists

- Read all nine GTD.txt lists and keep every line you did not touch exactly as it was.
- Show the next actions: what can be done now, and why the rest has to wait.
- Complete, cancel, repeat, archive and restore tasks, with subtasks and projects.
- Search, filter and sort by context, project, priority, due date, time or energy.
- Manage checklists, ticklers, horizons and the Weekly Review.

### With CalDAV calendars

- Find all calendars of an account from one address.
- Read, create, edit and delete events, including repeating events and single changes in a series.
- Work offline, queue changes, and sync only what changed.
- Merge changes that two devices made to different parts of the same event, and let the person choose when they changed the same part.
- Move an event to another calendar or another account.
- Handle time zones, all-day events and up to three reminders per event.

### With WebDAV folders

- List folders and check a file's version.
- Read, create, update and delete files, and create folders.
- Refuse to overwrite a file that changed after you read it.

The package pages have the complete lists, with examples and limits.

## Install

You need Node.js 22.18 or later in the Node 22 line, or Node.js 24 or later. The packages are ES modules with TypeScript types. They are published as files on [GitHub Releases](https://github.com/herenowgr/PlainDo-core/releases), not on the npm registry.

For GTD.txt lists:

```sh
npm install https://github.com/herenowgr/PlainDo-core/releases/download/v0.1.8/plaindo-gtdtxt-core-0.1.8.tgz
```

For CalDAV and WebDAV:

```sh
npm install https://github.com/herenowgr/PlainDo-core/releases/download/v0.1.8/plaindo-dav-core-0.1.8.tgz
```

For transfers between the two, install all three in one command, so that npm finds the two packages that `gtdtxt-dav` needs:

```sh
npm install https://github.com/herenowgr/PlainDo-core/releases/download/v0.1.8/plaindo-gtdtxt-core-0.1.8.tgz https://github.com/herenowgr/PlainDo-core/releases/download/v0.1.8/plaindo-dav-core-0.1.8.tgz https://github.com/herenowgr/PlainDo-core/releases/download/v0.1.8/plaindo-gtdtxt-dav-0.1.8.tgz
```

Each release has a `SHA256SUMS.txt` to check the files. Commit your `package-lock.json`, so that every install uses the same ones.

## A first look

```js
import { actionViews, emptyCollection, readRecords, saveRecord } from '@plaindo/gtdtxt-core';

let lists = emptyCollection();
lists = saveRecord(lists, { destination: 'todo.txt', raw: 'Call the library @phone' });
lists = saveRecord(lists, { destination: 'todo.txt', raw: 'Return the books t:2099-01-01' });

const { all, next } = actionViews(readRecords(lists), '2027-01-10');
console.log(next.map((task) => task.record.description)); // The task you can do today
console.log(all.map((task) => task.reason));              // Why the other one waits
```

## Technical details

- **You stay in control.** The libraries do not open files, keep passwords or start a server. Your application gives them the text, a Fetch function and a place to store the calendar cache. This is why the same code runs in a desktop app, on Android and in a Node.js server.
- **Safe writes.** Updates and deletions on a server use strong ETags with `If-Match`, and new files use `If-None-Match: *`. This protects the data on servers that respect these headers.
- **Text stays as it was.** Line endings, the byte order mark, unknown fields and the order of lines are kept.
- **Standards.** WebDAV, CalDAV, collection sync (RFC 6578), iCalendar (RFC 5545) and the [GTD.txt grammar](https://github.com/herenowgr/GTD.txt/blob/main/GRAMMAR.md).
- **Proven libraries underneath.** [tsdav](https://www.npmjs.com/package/tsdav/v/2.5.2) 2.5.2 for DAV requests, [ical.js](https://www.npmjs.com/package/ical.js/v/2.2.1) 2.2.1 for calendar data, `timezones-ical-library` for time zones and `saxes` for strict XML. The [DAV equivalence review](docs/dav-equivalence.md) explains what Core adds to tsdav, and why.

### Build and test

```sh
npm ci
npm test
npm run test:pack
```

`npm test` builds the packages and runs the behavior tests. The parser is also tested against the [reference cases](https://github.com/herenowgr/GTD.txt/blob/main/examples/parsing-cases.json) of the GTD.txt protocol. `npm run test:pack` installs the finished packages in empty Node.js projects and uses them there, including `dav-core` on its own.

The [test workflow](.github/workflows/test.yml) runs on Node.js 22, 24 and 26. A push to `main` also produces the tested packages with `SOURCE-SHA.txt` and `SHA256SUMS.txt`. A release contains those same files.

## License

[MIT](LICENSE). You can use, change and share PlainDo Core in personal, educational and commercial work. Keep the copyright and license notices when you share it. The libraries it depends on have their own licenses.
