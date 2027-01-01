// SPDX-License-Identifier: MIT
import ICAL from '#ical';
import type { CalendarOccurrence, EventDraft } from './calendarEvents.ts';
import { exactProviderTime, existsInZone, inZone, isFloating, localTime, offsetDays, zoneById } from './calendarTime.ts';
import { isCalendarDate } from './dates.ts';

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;

export const maximumCalendarReminderMinutes = 2_147_483_647;
export const androidReminderMethodProperty = 'x-plaindo-android-reminder-method';

export function calendarReminderEntries(value: string) {
  if (!value || value === 'existing') return [];
  const entries = [...new Set(value.split(','))].map((item) => {
    const match = /^(email:)?(\d+)$/u.exec(item);
    return { minutes: match ? Number(match[2]) : NaN, email: !!match?.[1] };
  });
  if (value.split(',').length > 3 || entries.some(({ minutes }) => !Number.isSafeInteger(minutes) || minutes > maximumCalendarReminderMinutes)) {
    throw new Error('Choose a valid reminder.');
  }
  return entries;
}

export function calendarReminderMinutes(value: string) {
  return [...new Set(calendarReminderEntries(value).map(({ minutes }) => minutes))];
}

export function timeProperty(component: Component, name: string, value: Time, preserveExact = false) {
  const previous = component.getFirstPropertyValue(name);
  const sameTime = preserveExact && previous instanceof ICAL.Time &&
    previous.toString() === value.toString() && previous.zone.tzid === value.zone.tzid;
  const property = component.updatePropertyWithValue(name, value);
  property.removeParameter('tzid');
  // Provider instants and zones describe the old value, including any cloned master time.
  if (!sameTime) {
    property.removeParameter('x-plaindo-instant');
    property.removeParameter('x-plaindo-zone');
  }
  if (!value.isDate && !isFloating(value) && value.zone !== ICAL.Timezone.utcTimezone) property.setParameter('tzid', value.zone.tzid);
  return property;
}

function replaceText(component: Component, name: string, value: string) {
  if (value) component.updatePropertyWithValue(name, value);
  else component.removeAllProperties(name);
}

/**
 * RFC 5545: UNTIL is a date when DTSTART is a date, local time when DTSTART is floating, and UTC otherwise.
 * After the start changes between these forms, keep the same last day.
 */
function alignUntil(component: Component, previous?: Time) {
  const property = component.getFirstProperty('rrule');
  const rule = property?.getFirstValue();
  const start = component.getFirstPropertyValue('dtstart');
  if (!property || !(rule instanceof ICAL.Recur) || !rule.until || !(start instanceof ICAL.Time)) return;
  const until = rule.until;
  const oldZone = previous && !previous.isDate ? previous.zone : start.isDate ? ICAL.Timezone.localTimezone : start.zone;
  // The wall-clock date and time of UNTIL where the series used to happen.
  const wall = until.isDate ? until.clone()
    : isFloating(until) || until.zone === oldZone ? until.clone() : until.convertToZone(oldZone ?? ICAL.Timezone.utcTimezone);
  let next: Time;
  if (start.isDate) {
    if (until.isDate) return;
    next = ICAL.Time.fromDateString(wall.toString().slice(0, 10));
  } else if (isFloating(start)) {
    if (!until.isDate && isFloating(until)) return;
    next = ICAL.Time.fromDateTimeString(until.isDate ? `${wall.toString().slice(0, 10)}T23:59:59` : wall.toString().slice(0, 19));
  } else {
    if (!until.isDate && !isFloating(until) && until.zone === ICAL.Timezone.utcTimezone) return;
    const local = ICAL.Time.fromDateTimeString(until.isDate ? `${wall.toString().slice(0, 10)}T23:59:59` : wall.toString().slice(0, 19));
    local.zone = start.zone;
    next = local.convertToZone(ICAL.Timezone.utcTimezone);
  }
  rule.until = next;
  property.setValue(rule);
}

/** After a series moves, keep its last occurrence inside UNTIL (RFC 5545 compares UNTIL with each start). */
function keepLastOccurrence(component: Component, before: Time, previousUntil: Time) {
  const property = component.getFirstProperty('rrule');
  const rule = property?.getFirstValue();
  const after = component.getFirstPropertyValue('dtstart');
  if (!property || !(rule instanceof ICAL.Recur) || !rule.until || !(after instanceof ICAL.Time)) return;
  if (before.toString() === after.toString() && before.zone.tzid === after.zone.tzid) return;
  const parts = Object.keys(rule.parts);
  if (['SECONDLY', 'MINUTELY', 'HOURLY'].includes(rule.freq) || parts.some((part) => ['BYHOUR', 'BYMINUTE', 'BYSECOND'].includes(part))) {
    if (before.isDate || after.isDate || previousUntil.isDate) return;
    const shifted = previousUntil.clone();
    shifted.addDuration(after.subtractDateTz(before));
    rule.until = shifted;
    property.setValue(rule);
    return;
  }
  const day = (time: Time) => Date.parse(time.toString().slice(0, 10) + 'T00:00:00Z');
  const lastDay = (until: Time, start: Time) => {
    if (until.isDate || start.isDate) return day(until);
    const wall = isFloating(until) || isFloating(start) ? until : until.convertToZone(start.zone);
    return day(wall) - (wall.toString().slice(11, 19) < start.toString().slice(11, 19) ? 86_400_000 : 0);
  };
  // BYDAY and similar parts fix the days themselves, so only the time of day can move.
  const moved = parts.some((part) => part.startsWith('BY')) ? 0 : day(after) - day(before);
  const wanted = lastDay(previousUntil, before) + moved;
  if (lastDay(rule.until, after) === wanted) return;
  const date = new Date(wanted).toISOString().slice(0, 10);
  if (after.isDate) rule.until = ICAL.Time.fromDateString(date);
  else {
    const local = ICAL.Time.fromDateTimeString(date + 'T23:59:59');
    if (isFloating(after)) rule.until = local;
    else {
      local.zone = after.zone;
      rule.until = local.convertToZone(ICAL.Timezone.utcTimezone);
    }
  }
  property.setValue(rule);
}

export function updateEvent(root: Component, component: Component, draft: EventDraft, original?: EventDraft, instance?: { start: Time; end: Time } | true) {
  const title = draft.title.trim();
  if (!title) throw new Error('Enter an event title.');
  if (!isCalendarDate(draft.date) || !isCalendarDate(draft.endDate)) throw new Error('Choose valid start and end dates.');
  const previousStart = component.getFirstPropertyValue('dtstart');
  const previousRule = component.getFirstPropertyValue('rrule');
  const previousUntil = previousRule instanceof ICAL.Recur ? previousRule.until?.clone() : undefined;
  const timeFormatChanged = !original || draft.allDay !== original.allDay || draft.zone !== original.zone;
  const startChanged = timeFormatChanged || draft.date !== original?.date || draft.start !== original?.start;
  const endChanged = timeFormatChanged || draft.endDate !== original?.endDate || draft.end !== original?.end;
  const inherited = typeof instance === 'object' ? instance : undefined;
  if (startChanged || endChanged) {
    if (!draft.allDay && (!draft.start || !draft.end)) throw new Error('Choose a start and end time.');
    const event = new ICAL.Event(component);
    const replaceStart = startChanged || !!inherited;
    const replaceEnd = endChanged || !!inherited || !component.hasProperty('dtend');
    const start = startChanged ? localTime(root, draft.date, draft.allDay ? '' : draft.start, draft.zone)
      : inherited?.start ?? event.startDate;
    const end = endChanged ? localTime(root, draft.allDay ? offsetDays(draft.endDate, 1) : draft.endDate, draft.allDay ? '' : draft.end, draft.zone)
      : inherited?.end ?? occurrenceEnd(event);
    const actualStart = startChanged ? start : exactProviderTime(event, 'dtstart', start);
    const actualEnd = endChanged ? end : exactProviderTime(event, 'dtend', end);
    const length = actualEnd.compare(actualStart);
    if (length < 0 || (draft.allDay && length === 0)) throw new Error('The end must not be before the start.');
    if (replaceStart) timeProperty(component, 'dtstart', start, !startChanged);
    // RFC 5545 requires DTEND to be later than DTSTART. An event with no length has only a start.
    if (length === 0) component.removeAllProperties('dtend');
    else if (replaceEnd) timeProperty(component, 'dtend', end, !endChanged);
    component.removeAllProperties('duration');
  } else if (inherited) {
    timeProperty(component, 'dtstart', inherited.start, true);
    if (inherited.end.compare(inherited.start) === 0) component.removeAllProperties('dtend');
    else if (!component.hasProperty('duration')) timeProperty(component, 'dtend', inherited.end, true);
  }
  replaceText(component, 'summary', title);
  replaceText(component, 'description', draft.notes);
  replaceText(component, 'location', draft.location.trim());
  replaceText(component, 'url', draft.url.trim());
  if (!instance && draft.repeat !== original?.repeat) {
    component.removeAllProperties('rrule');
    if (draft.repeat) component.addPropertyWithValue('rrule', ICAL.Recur.fromString(draft.repeat));
  }
  alignUntil(component, previousStart instanceof ICAL.Time ? previousStart : undefined);
  if (!instance && draft.repeat === original?.repeat && previousStart instanceof ICAL.Time && previousUntil) {
    keepLastOccurrence(component, previousStart, previousUntil);
  }
  if (draft.alarm !== original?.alarm && draft.alarm !== 'existing') {
    component.removeAllSubcomponents('valarm');
    for (const { minutes, email } of calendarReminderEntries(draft.alarm)) {
      if (email && !/^https:\/\/android-[0-9a-f-]{36}\.android-calendar\.invalid\//u.test(draft.calendar)) {
        throw new Error('Choose an Android calendar that supports email reminders.');
      }
      const alarm = new ICAL.Component('valarm');
      alarm.addPropertyWithValue('action', 'DISPLAY');
      if (email) alarm.addPropertyWithValue(androidReminderMethodProperty, 'EMAIL');
      alarm.addPropertyWithValue('description', title);
      alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-minutes * 60));
      component.addSubcomponent(alarm);
    }
  }
  component.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  component.updatePropertyWithValue('sequence', (Number(component.getFirstPropertyValue('sequence')) || 0) + 1);
}

export function newCalendarEvent(draft: EventDraft, id: string) {
  const root = new ICAL.Component('vcalendar');
  root.addPropertyWithValue('version', '2.0');
  root.addPropertyWithValue('prodid', '-//PlainDo//Calendar//EN');
  const component = new ICAL.Component('vevent');
  root.addSubcomponent(component);
  component.addPropertyWithValue('uid', `${id}@plaindo.local`);
  updateEvent(root, component, draft);
  return root.toString();
}

export function parseCalendar(data: string) {
  const root = new ICAL.Component(ICAL.parse(data));
  if (root.name !== 'vcalendar') throw new Error('The server returned an invalid calendar event.');
  for (const component of root.getAllSubcomponents('vevent')) {
    for (const property of component.getAllProperties()) {
      const zone = property.getParameter('tzid');
      if (typeof zone === 'string') zoneById(root, zone, true);
    }
  }
  return root;
}

export function includesScheduling(root: Component): boolean {
  return root.hasProperty('attendee') || root.hasProperty('method') ||
    root.getAllSubcomponents('vevent').some((component) => component.hasProperty('attendee') ||
      !!component.getFirstProperty('recurrence-id')?.getParameter('range'));
}

export function isStandaloneEvent(root: Component) {
  const entries = root.getAllSubcomponents('vevent');
  if (entries.length !== 1 || includesScheduling(root) ||
      root.getAllSubcomponents().some(({ name }) => name !== 'vevent' && name !== 'vtimezone')) return false;
  const [entry] = entries;
  const event = new ICAL.Event(entry);
  return !entry.hasProperty('recurrence-id') && !entry.hasProperty('organizer') && !event.isRecurring() &&
    !entry.getAllSubcomponents('valarm').some((alarm) => alarm.hasProperty(androidReminderMethodProperty));
}

export function identity(time: Time) {
  return time.isDate || isFloating(time) ? time.toString() : time.convertToZone(ICAL.Timezone.utcTimezone).toString();
}

/** RFC 5545 §3.3.6: add calendar weeks and days before counting elapsed seconds. */
function durationEnd(start: Time, duration: InstanceType<typeof ICAL.Duration>, elapsedDays = false) {
  const end = start.clone();
  const days = elapsedDays ? 0 : (duration.weeks * 7 + duration.days) * (duration.isNegative ? -1 : 1);
  const seconds = duration.toSeconds() - days * 86400;
  if (!seconds || start.isDate || isFloating(start) || start.zone === ICAL.Timezone.utcTimezone) {
    end.addDuration(duration);
    return end;
  }
  end.adjust(days, 0, 0, 0);
  const utc = end.convertToZone(ICAL.Timezone.utcTimezone);
  utc.adjust(0, 0, 0, seconds);
  const local = inZone(utc, start.zone);
  return local.compare(utc) === 0 ? local : utc;
}

export function occurrenceEnd(event: InstanceType<typeof ICAL.Event>, start?: Time) {
  if (!start && !event.component.hasProperty('duration')) return event.endDate;
  // With DTEND the entire interval, including whole days, is elapsed time.
  return durationEnd(start ?? event.startDate, event.duration, event.component.hasProperty('dtend'));
}

export function periodEnd(period: InstanceType<typeof ICAL.Period>) {
  return period.end ?? durationEnd(period.start, period.duration);
}

export function text(component: Component, name: string) {
  const value = component.getFirstPropertyValue(name);
  return typeof value === 'string' ? value : '';
}

function recurrenceProperty(component: Component, name: 'exdate' | 'rdate', time: Time) {
  const property = new ICAL.Property(name);
  property.setValue(time);
  if (!time.isDate && !isFloating(time) && time.zone !== ICAL.Timezone.utcTimezone) property.setParameter('tzid', time.zone.tzid);
  component.addProperty(property);
}

function adjustSeries(root: Component, master: Component, entries: Component[], before: Time, changingRule: boolean, removeRule: boolean) {
  const exceptions = entries.filter((entry) => entry.hasProperty('recurrence-id'));
  if (removeRule) {
    for (const entry of exceptions) root.removeSubcomponent(entry);
    for (const name of ['exdate', 'rdate', 'exrule']) master.removeAllProperties(name);
    return;
  }
  const after = master.getFirstPropertyValue('dtstart') as Time;
  const moving = before.toString() !== after.toString() || before.zone.tzid !== after.zone.tzid;
  if (!moving && !changingRule) return;
  const adjustments = master.getAllProperties('exdate').concat(master.getAllProperties('rdate'));
  if (!adjustments.length && !exceptions.length) return;
  if (before.isDate !== after.isDate) throw new Error('Clear the recurrence before changing a series with individual changes between timed and all-day.');
  const wallTime = (time: Time) => Date.parse(`${time.toString().slice(0, 19)}${time.isDate ? 'T00:00:00' : ''}Z`);
  const delta = wallTime(after) - wallTime(before);
  function shifted(time: Time) {
    // An individually timed occurrence of an all-day series (or the reverse) moves by whole dates.
    const sameKind = time.isDate === before.isDate;
    const target = sameKind ? after : time;
    const source = !sameKind || time.isDate || isFloating(time) || isFloating(before) ? time : inZone(time, before.zone);
    const offset = sameKind ? delta : Date.parse(after.toString().slice(0, 10)) - Date.parse(before.toString().slice(0, 10));
    const wall = new Date(wallTime(source) + offset).toISOString();
    return localTime(root, wall.slice(0, 10), target.isDate ? '' : wall.slice(11, 19), isFloating(target) ? 'floating' : target.zone.tzid);
  }
  for (const property of adjustments) {
    const values = property.getValues();
    if (values.some((value) => !(value instanceof ICAL.Time))) {
      throw new Error('This series uses custom recurrence periods. Keep its original schedule to edit the other details.');
    }
    master.removeProperty(property);
    for (const value of values as Time[]) recurrenceProperty(master, property.name as 'exdate' | 'rdate', shifted(value));
  }
  for (const entry of exceptions) {
    const anchor = shifted(entry.getFirstPropertyValue('recurrence-id') as Time);
    timeProperty(entry, 'recurrence-id', anchor, true);
    const start = entry.getFirstPropertyValue('dtstart');
    const end = entry.getFirstPropertyValue('dtend');
    if (moving && start instanceof ICAL.Time) {
      const moved = shifted(start);
      timeProperty(entry, 'dtstart', moved, true);
      if (end instanceof ICAL.Time) {
        // Move the local start with the series, then count elapsed time across clock changes.
        const finish = moved.isDate || isFloating(moved) ? moved.clone() : moved.convertToZone(ICAL.Timezone.utcTimezone);
        finish.addDuration(end.subtractDateTz(start));
        const local = inZone(finish, moved.zone);
        timeProperty(entry, 'dtend', local.compare(finish) === 0 ? local : finish, true);
      }
    }
    if (changingRule) recurrenceProperty(master, 'rdate', anchor);
  }
}

export function editCalendarEvent(occurrence: CalendarOccurrence, scope: 'series' | 'instance', draft: EventDraft | null) {
  if (!occurrence.writable) throw new Error('This calendar event is read-only.');
  const root = parseCalendar(occurrence.source.data);
  const entries = root.getAllSubcomponents('vevent').filter((entry) => text(entry, 'uid') === occurrence.uid);
  const master = entries.find((entry) => !entry.hasProperty('recurrence-id'));
  if (!master) throw new Error('The original event could not be found.');
  if (scope === 'series') {
    if (!draft) return null;
    const before = (master.getFirstPropertyValue('dtstart') as Time).clone();
    const changingRule = occurrence.series.repeat !== draft.repeat;
    updateEvent(root, master, draft, occurrence.series);
    adjustSeries(root, master, entries, before, changingRule, changingRule && !draft.repeat);
  } else {
    if (!occurrence.recurrence) throw new Error('Choose a recurring occurrence first.');
    const anchor = occurrence.recurrence;
    const existing = entries.find((entry) => {
      const id = entry.getFirstPropertyValue('recurrence-id');
      return id instanceof ICAL.Time && identity(id) === identity(anchor);
    });
    if (!draft) {
      if (existing) root.removeSubcomponent(existing);
      recurrenceProperty(master, 'exdate', anchor);
      master.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
      master.updatePropertyWithValue('sequence', (Number(master.getFirstPropertyValue('sequence')) || 0) + 1);
    } else {
      const component = existing ?? new ICAL.Component(JSON.parse(JSON.stringify(master.toJSON())));
      if (!existing) root.addSubcomponent(component);
      for (const name of ['rrule', 'exrule', 'rdate', 'exdate']) component.removeAllProperties(name);
      const recurrence = timeProperty(component, 'recurrence-id', anchor, true);
      const series = new ICAL.Event(master);
      if (!existing) {
        const original = exactProviderTime(series, 'dtstart', anchor);
        if (original !== anchor) recurrence.setParameter('x-plaindo-instant', original.toJSDate().toISOString());
      }
      const period = !existing && master.getAllProperties('rdate').flatMap((property) => property.getValues())
        .find((value) => value instanceof ICAL.Period && existsInZone(value.start) && identity(value.start) === identity(anchor));
      if (period) component.removeAllProperties('duration');
      const schedule = existing ? true : { start: anchor, end: period ? periodEnd(period) : occurrenceEnd(series, anchor) };
      updateEvent(root, component, draft, occurrence.draft, schedule);
    }
  }
  return root.toString();
}
