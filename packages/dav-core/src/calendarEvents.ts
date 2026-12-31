// SPDX-License-Identifier: MIT
import ICAL from 'ical.js';
import { androidReminderMethodProperty, identity, occurrenceEnd, maximumCalendarReminderMinutes, parseCalendar, text, timeProperty } from './calendarEventEdit.ts';
import { exactProviderTime, existsInZone, inZone, isFloating, offsetDays, unknownZones } from './calendarTime.ts';
import { localDate } from './dates.ts';

export { androidReminderMethodProperty, calendarReminderEntries, calendarReminderMinutes, editCalendarEvent, maximumCalendarReminderMinutes, newCalendarEvent, parseCalendar } from './calendarEventEdit.ts';
export { calendarInstant, offsetDays, zoneById } from './calendarTime.ts';

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
type IcalEvent = InstanceType<typeof ICAL.Event>;

export type EventResource = {
  calendar: string; url: string; data: string; etag?: string; pending?: boolean; conflicted?: boolean;
  transferring?: boolean; restrictTransfer?: boolean;
};

export type EventDraft = {
  title: string; calendar: string; date: string; endDate: string; allDay: boolean;
  start: string; end: string; zone: string; location: string; notes: string; url: string;
  repeat: string; alarm: string;
};
export type CalendarOccurrence = {
  key: string; source: EventResource; uid: string; title: string; date: string; lastDate: string;
  time: string; endTime: string; endDate: string; allDay: boolean; recurring: boolean; writable: boolean;
  editRestriction?: 'schedule' | 'version' | 'structure' | 'zone';
  recurrence?: Time;
  startSecond?: number; endSecond?: number;
  reminderAt?: number;
  floatingReminder?: { start: string; minutes: number };
  reminders: { at: number; minutes: number; localStart?: string }[];
  draft: EventDraft;
  series: EventDraft;
};

export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function localMidnight(date: string) {
  return new Date(`${date}T00:00:00`);
}

export function emptyEventDraft(date: string, calendar: string): EventDraft {
  return { title: '', calendar, date, endDate: date, allDay: false, start: '09:00', end: '10:00', zone: deviceTimeZone(),
    location: '', notes: '', url: '', repeat: '', alarm: '' };
}

function displayed(time: Time) {
  const literal = time.toString();
  if (time.isDate || isFloating(time)) return { date: literal.slice(0, 10), time: literal.slice(11, 16) };
  const instant = time.toJSDate();
  const hours = String(instant.getHours()).padStart(2, '0');
  const minutes = String(instant.getMinutes()).padStart(2, '0');
  return { date: localDate(instant), time: hours + ':' + minutes };
}

function endDay(start: Time, end: Time, inDeviceZone: boolean) {
  const date = inDeviceZone ? displayed(end) : { date: end.toString().slice(0, 10), time: end.toString().slice(11, 16) };
  const first = inDeviceZone ? displayed(start).date : start.toString().slice(0, 10);
  return date.date > first && (start.isDate || (date.time === '00:00' && end.second === 0)) ? offsetDays(date.date, -1) : date.date;
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();
export function calendarWallTime(instant: Date, zone: string) {
  let clock = wallClocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    wallClocks.set(zone, clock);
  }
  const parts = Object.fromEntries(clock.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

function alarmMinutes(alarm: Component, includeEmail = false) {
  if (!includeEmail && text(alarm, androidReminderMethodProperty) === 'EMAIL') return;
  const trigger = alarm.getFirstPropertyValue('trigger');
  const seconds = trigger instanceof ICAL.Duration ? trigger.toSeconds() : NaN;
  const related = alarm.getFirstProperty('trigger')?.getParameter('related');
  return text(alarm, 'action') === 'DISPLAY' && !alarm.hasProperty('repeat') && (!related || related === 'START') &&
    Number.isSafeInteger(seconds) && seconds <= 0 && seconds % 60 === 0 ? Math.abs(seconds) / 60 : undefined;
}

function alarmValue(component: Component) {
  const alarms = component.getAllSubcomponents('valarm');
  const minutes = alarms.map((alarm) => alarmMinutes(alarm, true));
  return minutes.length <= 3 && minutes.every((value) => value !== undefined && value <= maximumCalendarReminderMinutes)
    ? minutes.map((value, index) => text(alarms[index], androidReminderMethodProperty) === 'EMAIL' ? `email:${value}` : value).join(',')
    : 'existing';
}

function draftFrom(event: InstanceType<typeof ICAL.Event>, start: Time, end: Time, calendar: string): EventDraft {
  const startZone = event.component.getFirstProperty('dtstart')?.getParameter('x-plaindo-zone');
  const startText = typeof startZone === 'string' ? calendarWallTime(start.toJSDate(), startZone) : start.toString();
  // An EventDraft has one zone, even when the calendar uses a different zone for DTEND.
  const endText = typeof startZone === 'string' ? calendarWallTime(end.toJSDate(), startZone)
    : end.zone.tzid === start.zone.tzid ? end.toString() : inZone(end, start.zone).toString();
  const date = startText.slice(0, 10);
  const repeat = event.component.getFirstPropertyValue('rrule');
  return { title: event.summary ?? '', calendar, date, endDate: start.isDate ? endDay(start, end, false) : endText.slice(0, 10),
    allDay: start.isDate, start: startText.slice(11, 16) || '09:00', end: endText.slice(11, 16) || '10:00',
    zone: start.isDate ? deviceTimeZone() : typeof startZone === 'string' ? startZone : isFloating(start) ? 'floating' : start.zone.tzid,
    location: event.location ?? '', notes: event.description ?? '', url: text(event.component, 'url'),
    repeat: repeat instanceof ICAL.Recur ? repeat.toString() : '', alarm: alarmValue(event.component),
  };
}

function includesScheduling(root: Component): boolean {
  return root.hasProperty('attendee') || root.hasProperty('method') ||
    root.getAllSubcomponents('vevent').some((component) => component.hasProperty('attendee') ||
      !!component.getFirstProperty('recurrence-id')?.getParameter('range'));
}

const supportedTransferFields = new Set([
  'uid', 'summary', 'description', 'location', 'url', 'dtstart', 'dtend', 'duration', 'dtstamp', 'created', 'last-modified', 'sequence',
]);

export function isTransferableCalendarEvent(event: CalendarOccurrence) {
  if (!event.writable || !event.source.etag || event.source.pending || event.source.transferring || event.source.restrictTransfer ||
    event.recurring || event.draft.alarm) return false;
  const root = parseCalendar(event.source.data);
  const entries = root.getAllSubcomponents('vevent');
  if (entries.length !== 1 || entries[0].getAllSubcomponents().length) return false;
  const properties = entries[0].getAllProperties();
  return properties.every(({ name }) => supportedTransferFields.has(name)) &&
    new Set(properties.map(({ name }) => name)).size === properties.length;
}

function calendarEntries(source: EventResource) {
  const root = parseCalendar(source.data);
  const entries = root.getAllSubcomponents('vevent');
  const masters = new Map<string, IcalEvent>();
  const exceptions: IcalEvent[] = [];
  const cancelledSeries = new Set<string>();
  for (const component of entries) {
    const event = new ICAL.Event(component, { exceptions: [] });
    if (!event.uid) continue;
    if (text(component, 'status') === 'CANCELLED') {
      if (!event.recurrenceId) cancelledSeries.add(event.uid);
      else if (!event.startDate) {
        // Give the recurrence engine an in-memory anchor for this cancellation.
        // Leave the original iCalendar data untouched.
        const cancellation = new ICAL.Component(JSON.parse(JSON.stringify(component.toJSON())));
        timeProperty(cancellation, 'dtstart', event.recurrenceId);
        exceptions.push(new ICAL.Event(cancellation));
        continue;
      }
    }
    if (!event.startDate) continue;
    if (event.recurrenceId) exceptions.push(event);
    else masters.set(event.uid, event);
  }
  for (const uid of cancelledSeries) masters.delete(uid);
  const activeExceptions = exceptions.filter(({ uid }) => !cancelledSeries.has(uid));
  for (const exception of activeExceptions) masters.get(exception.uid)?.relateException(exception);
  const editRestriction: CalendarOccurrence['editRestriction'] = unknownZones.has(root) ? 'zone' : includesScheduling(root) ? 'schedule'
    : root.hasProperty('x-plaindo-android-readonly') ? 'structure'
    : !source.etag && !source.pending ? 'version'
    : masters.size !== 1 || new Set(entries.map((entry) => text(entry, 'uid'))).size !== 1 ? 'structure' : undefined;
  return { masters, exceptions: activeExceptions, editRestriction };
}

function occurrenceCollector(source: EventResource, restriction: CalendarOccurrence['editRestriction'], range?: { from: string; to: string }) {
  const result = new Map<string, CalendarOccurrence>();
  function add(event: IcalEvent, start: Time, end: Time, master: IcalEvent | undefined, recurrence?: Time) {
    if (text(event.component, 'status') === 'CANCELLED' || (master && text(master.component, 'status') === 'CANCELLED')) return;
    const actualStart = exactProviderTime(event, 'dtstart', start);
    let actualEnd = exactProviderTime(event, 'dtend', end);
    const duration = event.component.getFirstPropertyValue('duration');
    if (actualStart !== start && !event.component.hasProperty('dtend') && duration instanceof ICAL.Duration) {
      actualEnd = actualStart.clone();
      actualEnd.addDuration(duration);
    }
    const shown = displayed(actualStart);
    const shownEnd = displayed(actualEnd);
    const lastDate = endDay(actualStart, actualEnd, true);
    if (range && (lastDate < range.from || shown.date >= range.to)) return;
    const key = `${source.url}\n${event.uid}\n${recurrence ? identity(recurrence) : ''}`;
    const draft = draftFrom(event, start, end, source.calendar);
    const offsets = [...new Set(event.component.getAllSubcomponents('valarm').map((alarm) => alarmMinutes(alarm))
      .filter((minutes): minutes is number => minutes !== undefined))];
    const localStart = !start.isDate && isFloating(start) ? start.toString() : undefined;
    const reminders = offsets.map((minutes) => ({ minutes, at: actualStart.toJSDate().getTime() - minutes * 60_000, localStart }));
    const first = reminders[0];
    const editRestriction = restriction ?? (master ? undefined : 'structure');
    result.set(key, { key, source, uid: event.uid, title: event.summary || 'Untitled event', date: shown.date, lastDate,
      time: shown.time, endTime: shownEnd.time, endDate: shownEnd.date, allDay: start.isDate, recurrence, reminderAt: first?.at, reminders,
      recurring: !!recurrence || !!master?.isRecurring(), writable: !source.conflicted && !source.transferring && !editRestriction,
      ...(start.second && { startSecond: start.second }), ...(end.second && { endSecond: end.second }),
      ...(editRestriction && { editRestriction }),
      ...(first && localStart && { floatingReminder: { start: localStart, minutes: first.minutes } }),
      draft, series: master ? draftFrom(master, master.startDate, master.endDate, source.calendar) : draft,
    });
  }
  return { result, add };
}

export function calendarSearchEntries(source: EventResource) {
  const { masters, exceptions, editRestriction } = calendarEntries(source);
  const { result, add } = occurrenceCollector(source, editRestriction);
  for (const event of masters.values()) add(event, event.startDate, event.endDate, event);
  for (const event of exceptions) add(event, event.startDate, event.endDate, masters.get(event.uid), event.recurrenceId);
  return [...result.values()];
}

/** Let ical.js generate rule dates, counting only wall times that exist. EXDATE applies after COUNT. */
function* ruleStarts(rule: InstanceType<typeof ICAL.Recur>, start: Time) {
  const expansion = rule.clone();
  expansion.count = null;
  let remaining = rule.count ?? Infinity;
  const iterator = expansion.iterator(start);
  while (remaining > 0) {
    const time = iterator.next();
    if (!time) return;
    const valid = existsInZone(time);
    if (valid) remaining--;
    yield { time: time.clone(), valid };
  }
}

function* recurrenceStarts(event: IcalEvent) {
  const explicit: Time[] = [];
  if (!event.component.hasProperty('rrule')) explicit.push(event.startDate);
  const ends = new Map<string, Time>();
  for (const property of event.component.getAllProperties('rdate')) {
    for (const value of property.getValues()) {
      if (value instanceof ICAL.Period) {
        explicit.push(value.start);
        ends.set(identity(value.start), value.getEnd());
      } else if (value instanceof ICAL.Time) explicit.push(value);
    }
  }
  explicit.sort((a, b) => a.compare(b));
  const sources = [explicit.map((time) => ({ time, valid: true })).values(),
    ...event.component.getAllProperties('rrule').map((property) => {
      const rule = property.getFirstValue();
      if (!(rule instanceof ICAL.Recur)) throw new Error('Invalid recurrence rule.');
      return ruleStarts(rule, event.startDate);
    })];
  const heads = sources.map((source) => source.next().value);
  for (;;) {
    let index = -1;
    for (const [i, head] of heads.entries()) {
      if (head && (index < 0 || head.time.compare(heads[index]!.time) < 0)) index = i;
    }
    if (index < 0) return;
    const { time, valid } = heads[index]!;
    yield { time, valid, end: ends.size ? ends.get(identity(time)) : undefined };
    heads[index] = sources[index].next().value;
  }
}

function* occurrenceWork(source: EventResource, from: string, to: string, reminderWindow = false): Generator<void, CalendarOccurrence[]> {
  const { masters, exceptions, editRestriction } = calendarEntries(source);
  if (reminderWindow) {
    let longest = -1;
    for (const event of [...masters.values(), ...exceptions]) {
      for (const alarm of event.component.getAllSubcomponents('valarm')) {
        longest = Math.max(longest, alarmMinutes(alarm) ?? -1);
      }
    }
    if (longest < 0) return [];
    to = offsetDays(to, Math.ceil(longest / 1440));
  }
  const { result, add } = occurrenceCollector(source, editRestriction, { from, to });
  const excludedBySeries = new Map<string, Set<string>>();
  for (const event of masters.values()) {
    const rules = event.component.getAllProperties('exrule').map((property) => property.getFirstValue());
    const excluded = new Set<string>();
    if (rules.length) {
      excludedBySeries.set(event.uid, excluded);
      let until = to;
      for (const exception of exceptions) {
        if (exception.uid !== event.uid || displayed(exception.startDate).date >= to) continue;
        const date = displayed(exception.recurrenceId).date;
        if (date >= until) until = offsetDays(date, 1);
      }
      for (const rule of rules) {
        if (!(rule instanceof ICAL.Recur)) continue;
        let count = 0;
        for (const { time, valid } of ruleStarts(rule, event.startDate)) {
          if (displayed(time).date >= until) break;
          if (++count > 100_000) throw new Error('A calendar exclusion rule is too large to expand for these dates.');
          if (valid) excluded.add(identity(time));
          if (count % 32 === 0) yield;
        }
      }
    }
    const excludedDates = new Set<string>();
    for (const property of event.component.getAllProperties('exdate')) {
      for (const time of property.getValues()) if (time instanceof ICAL.Time) excludedDates.add(identity(time));
    }
    const omitted = (time: Time) => (excluded.size > 0 && excluded.has(identity(time))) ||
      (excludedDates.size > 0 && (excludedDates.has(identity(time)) || excludedDates.has(time.toString().slice(0, 10))));
    if (!event.isRecurring()) {
      if (!omitted(event.startDate)) add(event, event.startDate, event.endDate, event);
      continue;
    }
    let count = 0;
    for (const { time, valid, end } of recurrenceStarts(event)) {
      if (displayed(exactProviderTime(event, 'dtstart', time)).date >= to) break;
      if (++count > 100_000) throw new Error('A calendar recurrence is too large to expand for these dates.');
      if (valid && !omitted(time)) {
        const details = exceptions.length ? event.getOccurrenceDetails(time) : undefined;
        if (details && details.item !== event) add(details.item, details.startDate, details.endDate, event, details.recurrenceId);
        else add(event, time, end ?? occurrenceEnd(event, time), event, time);
      }
      if (count % 32 === 0) yield;
    }
  }
  // An overridden occurrence can move into the range from either side of it.
  for (const event of exceptions) {
    if (!excludedBySeries.get(event.uid)?.has(identity(event.recurrenceId))) {
      add(event, event.startDate, event.endDate, masters.get(event.uid), event.recurrenceId);
    }
  }
  return [...result.values()];
}

export function calendarOccurrences(source: EventResource, from: string, to: string) {
  const work = occurrenceWork(source, from, to);
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

function* calendarFeedWork(resources: readonly EventResource[], from: string, to: string, reminderWindow: boolean) {
  const events: CalendarOccurrence[] = [];
  let invalid = false;
  for (const resource of resources) {
    try {
      const occurrences = yield* occurrenceWork(resource, from, to, reminderWindow);
      for (const occurrence of occurrences) events.push(occurrence);
    } catch { invalid = true; }
    yield;
  }
  return { events, invalid };
}

/** Leave time for input and paint, even while expanding a long recurrence. */
export async function collectCalendarFeed(resources: readonly EventResource[], from: string, to: string, signal: AbortSignal, reminderWindow = false) {
  const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  await nextTask();
  const work = calendarFeedWork(resources, from, to, reminderWindow);
  let deadline = performance.now() + 8;
  while (!signal.aborted) {
    const step = work.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await nextTask();
      deadline = performance.now() + 8;
    }
  }
}
