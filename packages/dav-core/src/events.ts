// SPDX-License-Identifier: MIT
import ICAL from 'ical.js';
import { includesScheduling, isStandaloneEvent } from './calendarEventEdit.ts';
import { parseCalendar } from './calendarEvents.ts';
import type { EventResource } from './calendarEvents.ts';
import { matchesOpenXchangeWrite, sameCalendarData } from './calendarComparison.ts';
import { isCalendarDate } from './dates.ts';
import { CalDavError, parseCalDavMultistatus } from './discovery.ts';
import { isStrongEtag } from './etag.ts';
import { calDavRetryAt } from './retryAfter.ts';

export { calendarKey, matchesOpenXchangeWrite, sameCalendarData } from './calendarComparison.ts';

export type EventRequest = { calendar: string; url: string } & (
  | { method: 'REPORT' | 'PROPFIND' | 'PUT'; body: string; etag?: string; create?: boolean; reportDepth?: '0' | 'omit' }
  | { method: 'GET' | 'DELETE'; etag?: string }
);
export type EventTransport = (request: EventRequest) => Promise<{ status: number; text?: string; etag?: string; retryAfter?: string }>;

function requireStatus(status: number, expected: number[], retryAfter?: string) {
  if (expected.includes(status)) return;
  const message = status === 401 ? 'Reconnect to CalDAV to access this calendar.'
    : status === 403 ? 'Your account does not have permission for this change.'
    : status === 412 ? 'This event changed on the server. Refresh the calendar before trying again.'
    : `The CalDAV server returned HTTP ${status}.`;
  throw new CalDavError(message, status, calDavRetryAt(status, retryAfter));
}

function fileInCalendar(calendar: string, resource: string) {
  const collection = new URL(calendar);
  const url = new URL(resource);
  const prefix = collection.pathname.replace(/\/$/u, '') + '/';
  return collection.origin === url.origin && url.pathname.startsWith(prefix) && /^[^/]+$/u.test(url.pathname.slice(prefix.length));
}

/** A calendar's events. `incomplete` lists entries the server named without their data: keep their last saved copy. */
export type CalendarSnapshot = EventResource[] & { incomplete?: string[] };

const dav = 'DAV:';
const caldav = 'urn:ietf:params:xml:ns:caldav';
const collectionVersion = (token: string, ctag = '') => JSON.stringify(['validated-addresses', token, ctag]);
const xmlText = (value: string) => value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
const multigetBody = (urls: Iterable<string>) => `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="${caldav}"><d:prop><d:getetag/>` +
  `<c:calendar-data/></d:prop>${[...urls].map((url) => `<d:href>${xmlText(new URL(url).pathname)}</d:href>`).join('')}</c:calendar-multiget>`;
const incompleteCalendar = () => new CalDavError('The server returned an incomplete calendar.');

function reportTime(event: InstanceType<typeof ICAL.Component>, name: 'dtstart' | 'dtend') {
  const [property, duplicate] = event.getAllProperties(name);
  if (!property) return;
  // ical.js normalizes out-of-range dates and times, so validate the original jCal value too.
  const raw = property.jCal[3];
  const time = property.getFirstValue();
  if (duplicate || !(time instanceof ICAL.Time) || typeof raw !== 'string' || !isCalendarDate(raw.slice(0, 10)) ||
    (!time.isDate && !/^T(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)Z?$/u.test(raw.slice(10)))) throw incompleteCalendar();
  return time;
}

function readReportEvent(resource: ReturnType<typeof parseCalDavMultistatus>[number], calendar: string) {
  const { url, status, property } = resource;
  if (status !== undefined) requireStatus(status, [200]);
  const data = property(caldav, 'calendar-data')?.textContent;
  if (!data) throw incompleteCalendar();
  const root = parseCalendar(data);
  const events = root.getAllSubcomponents('vevent');
  if (!events.length) {
    const components = root.getAllSubcomponents().filter(({ name }) => name !== 'vtimezone');
    const first = components[0];
    const uid = first?.getFirstPropertyValue('uid');
    if (!first || !['vtodo', 'vjournal', 'vfreebusy'].includes(first.name) ||
      typeof uid !== 'string' || !uid.trim() || components.some((component) => {
        const stamp = component.getFirstPropertyValue('dtstamp');
        return component.name !== first.name || component.getAllProperties('uid').length !== 1 ||
          component.getFirstPropertyValue('uid') !== uid || component.getAllProperties('dtstamp').length !== 1 ||
          !(stamp instanceof ICAL.Time) || stamp.isDate || stamp.zone !== ICAL.Timezone.utcTimezone;
      })) throw incompleteCalendar();
    return null;
  }
  for (const event of events) {
    const start = reportTime(event, 'dtstart');
    const end = reportTime(event, 'dtend');
    const duration = event.getFirstPropertyValue('duration');
    if (!event.getFirstPropertyValue('uid') ||
      (!start && event.getFirstPropertyValue('status') !== 'CANCELLED') ||
      (start && end && (end.isDate !== start.isDate || end.compare(start) < 0)) ||
      (event.hasProperty('duration') && (!(duration instanceof ICAL.Duration) || end))) {
      throw incompleteCalendar();
    }
  }
  const tag = property(dav, 'getetag')?.textContent?.trim();
  return { calendar, url, data, etag: isStrongEtag(tag) ? tag : undefined };
}

export async function fetchCalendarEvents(transport: EventTransport, calendar: string): Promise<CalendarSnapshot> {
  const body = '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
    '<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">' +
    '<c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>';
  const response = await transport({ calendar, url: calendar, method: 'REPORT', body });
  requireStatus(response.status, [207], response.retryAfter);
  const incomplete = new Set<string>();
  const reported = new Map<string, EventResource | null>();
  const resources = parseCalDavMultistatus(response.text ?? '', calendar, true);
  const calendarPath = calendar.replace(/\/$/u, '');
  let yieldAt = performance.now() + 12;
  for (const { url, status, property } of resources) {
    // Let navigation and typing run during large imports without pacing small, quick reports.
    if (performance.now() >= yieldAt) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      yieldAt = performance.now() + 12;
    }
    if (url.replace(/\/$/u, '') === calendarPath) {
      if (status !== undefined) requireStatus(status, [200]);
      if (property('urn:ietf:params:xml:ns:caldav', 'calendar-data')) {
        throw new CalDavError('The server returned an incomplete calendar.');
      }
      continue;
    }
    if (!fileInCalendar(calendar, url)) throw new CalDavError('The server returned an incomplete calendar.');
    if (incomplete.has(url)) continue;
    const previous = reported.get(url);
    // Keep non-event rows until duplicate checks are done so a conflict cannot hide a saved event.
    try {
      const event = readReportEvent({ url, status, property }, calendar);
      if (previous !== undefined) {
        if (previous?.data === event?.data && previous?.etag === event?.etag) continue;
        throw new CalDavError('The server returned contradictory event versions.');
      }
      reported.set(url, event);
    } catch {
      incomplete.add(url);
      reported.delete(url);
    }
  }
  const snapshot = [...reported.values()].filter((event) => event !== null);
  if (incomplete.size && !snapshot.length) throw new CalDavError('The server returned an incomplete calendar.');
  return incomplete.size ? Object.assign(snapshot, { incomplete: [...incomplete] }) : snapshot;
}

/**
 * The collection's sync-token (RFC 6578) and CTag, which change whenever an event in it changes.
 * Returns undefined when the server provides neither, so the caller downloads the events.
 */
export async function calendarVersion(transport: EventTransport, calendar: string): Promise<string | undefined> {
  const body = '<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop>' +
    '<d:sync-token/><cs:getctag/></d:prop></d:propfind>';
  const response = await transport({ calendar, url: calendar, method: 'PROPFIND', body });
  const retryAt = calDavRetryAt(response.status, response.retryAfter);
  if (retryAt !== undefined) throw new CalDavError(`The CalDAV server returned HTTP ${response.status}.`, response.status, retryAt);
  if (response.status !== 207) return;
  const [collection] = parseCalDavMultistatus(response.text ?? '', calendar)
    .filter(({ url }) => url.replace(/\/$/u, '') === calendar.replace(/\/$/u, ''));
  if (!collection) return;
  const values = [collection.property('DAV:', 'sync-token'), collection.property('http://calendarserver.org/ns/', 'getctag')]
    .map((node) => node?.textContent?.trim() ?? '');
  // Recheck snapshots accepted before REPORT addresses were validated.
  return values.some(Boolean) ? collectionVersion(values[0], values[1]) : undefined;
}

/** An authoritative delta. Publish its version only with all of its changes. */
export async function fetchCalendarChanges(transport: EventTransport, calendar: string, previous: string | undefined) {
  if (!previous?.startsWith('["validated-addresses",')) return;
  let storedToken: unknown;
  try { [, storedToken] = JSON.parse(previous) as [string, unknown]; }
  catch { return; }
  if (typeof storedToken !== 'string' || !storedToken) return;
  let token = storedToken;
  const changed = new Map<string, boolean>();
  const calendarPath = calendar.replace(/\/$/u, '');
  for (let page = 0; ; page++) {
    if (page === 32) return 'full' as const;
    const body = `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${xmlText(token)}</d:sync-token>` +
      '<d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>';
    const response = await transport({ calendar, url: calendar, method: 'REPORT', reportDepth: '0', body });
    if ([400, 405, 415, 501].includes(response.status)) return 'unsupported' as const;
    if ([403, 409, 410, 422, 507].includes(response.status)) return 'full' as const;
    requireStatus(response.status, [207], response.retryAfter);
    const report: { syncToken?: string } = {};
    let more = false;
    const seen = new Set<string>();
    for (const { url, status, property } of parseCalDavMultistatus(response.text ?? '', calendar, true, report)) {
      // An unusable report never repairs itself, so the caller reads the whole calendar and compares its version instead.
      if (seen.has(url)) return 'unsupported' as const;
      if (url.replace(/\/$/u, '') === calendarPath) {
        if (status === 507) { more = true; continue; }
        // Some servers also list the collection itself. The full read ignores that row too.
        if (status === undefined || status === 200) continue;
      }
      seen.add(url);
      if (!fileInCalendar(calendar, url)) return 'unsupported' as const;
      if (status === 404) changed.set(url, false);
      else if ((status === undefined || status === 200) && property(dav, 'getetag')?.textContent?.trim()) changed.set(url, true);
      else return 'unsupported' as const;
    }
    if (!report.syncToken || (report.syncToken === token && (more || seen.size))) return 'unsupported' as const;
    token = report.syncToken;
    if (!more) break;
  }
  const fetch = [...changed].flatMap(([url, exists]) => exists ? [url] : []);
  const events: EventResource[] = [];
  for (let start = 0; start < fetch.length; start += 100) {
    const requested = new Set(fetch.slice(start, start + 100));
    const body = multigetBody(requested);
    const response = await transport({ calendar, url: calendar, method: 'REPORT', reportDepth: 'omit', body });
    if ([400, 405, 415, 501].includes(response.status)) return 'unsupported' as const;
    requireStatus(response.status, [207], response.retryAfter);
    for (const resource of parseCalDavMultistatus(response.text ?? '', calendar, true)) {
      if (!requested.delete(resource.url)) return 'full' as const;
      if (resource.status === 404) continue;
      let event: EventResource | null;
      try { event = readReportEvent(resource, calendar); }
      catch (error) {
        if (error instanceof CalDavError && error.status !== undefined) throw error;
        return 'full' as const; // The full read keeps the last copy of an unreadable event.
      }
      if (event) events.push(event); // Mixed collections can also contain VTODO or VJOURNAL.
    }
    if (requested.size) return 'full' as const;
  }
  return { events, replaced: new Set(changed.keys()), version: token === storedToken ? previous : collectionVersion(token) };
}

export async function readCalendarEvent(transport: EventTransport, calendar: string, url: string, contentsOnly = false): Promise<EventResource | null> {
  if (!fileInCalendar(calendar, url)) throw new Error('Invalid calendar event address.');
  const result = await transport({ calendar, url, method: 'GET' });
  if (result.status === 404) return null;
  requireStatus(result.status, [200], result.retryAfter);
  if (!result.text) throw new CalDavError('The server returned an empty event.');
  if (isStrongEtag(result.etag)) return { calendar, url, data: result.text, etag: result.etag };
  // A compressing proxy can weaken or drop the GET ETag. The DAV property still names the stored version.
  return !contentsOnly && await reportedEvent(transport, calendar, url) || { calendar, url, data: result.text, etag: undefined };
}

/** One event with its getetag from the same response, or undefined when the server cannot provide both. */
async function reportedEvent(transport: EventTransport, calendar: string, url: string) {
  const response = await transport({ calendar, url: calendar, method: 'REPORT', reportDepth: 'omit', body: multigetBody([url]) });
  const retryAt = calDavRetryAt(response.status, response.retryAfter);
  if (retryAt !== undefined) throw new CalDavError(`The CalDAV server returned HTTP ${response.status}.`, response.status, retryAt);
  if (response.status !== 207) return;
  try {
    const rows = parseCalDavMultistatus(response.text ?? '', calendar, true);
    const event = rows.length === 1 && rows[0].url === url ? readReportEvent(rows[0], calendar) : null;
    return event?.etag ? event : undefined;
  } catch { return; }
}

export function calendarEventUrl(calendar: string, id: string) {
  return new URL(`${encodeURIComponent(id)}.ics`, calendar.endsWith('/') ? calendar : calendar + '/').href;
}

function requireEventData(data: string) {
  const root = parseCalendar(data);
  if (!root.getFirstSubcomponent('vevent') || root.getFirstSubcomponent('vtodo') || root.getFirstSubcomponent('vjournal') ||
    includesScheduling(root)) throw new Error('This calendar event is read-only.');
  return root;
}

export async function writeCalendarEvent(transport: EventTransport, calendar: string, url: string, base: EventResource | null, body: string | null) {
  if (base) return changeCalendarEvent(transport, base, body);
  if (body === null) return;
  requireEventData(body);
  const response = await transport({ calendar, url, method: 'PUT', body, create: true });
  requireStatus(response.status, [200, 201, 204], response.retryAfter);
  return isStrongEtag(response.etag) ? response.etag : undefined;
}

export async function createCalendarEvent(transport: EventTransport, calendar: string, id: string, body: string,
  matchesWrite = matchesOpenXchangeWrite) {
  requireEventData(body);
  const url = calendarEventUrl(calendar, id);
  const alreadyCreated = async () => {
    try {
      const saved = await readCalendarEvent(transport, calendar, url, true);
      return !!saved && (sameCalendarData(saved.data, body) || matchesWrite(saved.data, body));
    } catch (error) {
      if (error instanceof CalDavError && error.retryAt !== undefined) throw error;
      return false;
    }
  };
  let response;
  try { response = await transport({ calendar, url, method: 'PUT', body, create: true }); }
  catch (failure) {
    if (failure instanceof CalDavError && failure.retryAt !== undefined) throw failure;
    if (await alreadyCreated()) return;
    throw failure;
  }
  if (response.status === 412 && await alreadyCreated()) return;
  requireStatus(response.status, [200, 201, 204], response.retryAfter);
}

export async function changeCalendarEvent(transport: EventTransport, resource: EventResource, body: string | null) {
  const response = await sendChange(transport, changeRequest(resource, body));
  return isStrongEtag(response.etag) ? response.etag : undefined;
}

function changeRequest(resource: EventResource, body: string | null, moving = false): EventRequest {
  const { calendar, url, etag } = resource;
  if (!fileInCalendar(calendar, url) || !isStrongEtag(etag)) throw new Error('Refresh this calendar before editing the event.');
  const root = requireEventData(resource.data);
  if (moving && !isStandaloneEvent(root)) throw new Error('Only standalone editable events can be moved.');
  if (body === null) return { calendar, url, method: 'DELETE', etag };
  requireEventData(body);
  return { calendar, url, method: 'PUT', etag, body };
}

async function sendChange(transport: EventTransport, request: EventRequest) {
  const response = await transport(request);
  requireStatus(response.status, request.method === 'DELETE' ? [200, 204, 404] : [200, 201, 204], response.retryAfter);
  return response;
}

/** Remembers that this device asked for a change, so a lost response is not mistaken for another device's change. */
export type SourceAttempt = { started?: boolean; remember: (started: boolean) => Promise<void> };

/** Runs one write of a move's source. A definite answer other than success clears the attempt. */
export async function attemptSourceChange<T>(attempt: SourceAttempt | undefined, change: () => Promise<T>): Promise<T> {
  if (attempt && !attempt.started) await attempt.remember(true);
  try { return await change(); }
  catch (error) {
    if (attempt && error instanceof CalDavError && error.status !== undefined && error.status < 500) await attempt.remember(false);
    throw error;
  }
}

/**
 * Deletes the original of a moved event. With an attempt, an original that disappears without this device's own
 * request was moved or deleted by another device, so both copies need a decision instead of a silent duplicate.
 */
export async function removeMovedEvent(transport: EventTransport, original: EventResource | null, attempt?: SourceAttempt) {
  const elsewhere = () => new Error('This event was already moved or deleted on another device. Check for a second copy, then stop this move.');
  if (!original) {
    if (attempt && !attempt.started) throw elsewhere();
    return;
  }
  const request = changeRequest(original, null, true);
  // remember(true) may update the caller's attempt object in place.
  const started = attempt?.started;
  const { status } = await attemptSourceChange(attempt, () => sendChange(transport, request));
  if (status === 404 && attempt && !started) {
    await attempt.remember(false);
    throw elsewhere();
  }
}
