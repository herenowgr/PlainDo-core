// SPDX-License-Identifier: MIT
import ICAL from '#ical';
import { tzlib_get_ical_block } from 'timezones-ical-library';
import { isCalendarDate } from './dates.ts';

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
type IcalEvent = InstanceType<typeof ICAL.Event>;

export function offsetDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

// Windows time zone names that Outlook and Exchange write without a VTIMEZONE.
const windowsZones: Record<string, string> = {
  'GTB Standard Time': 'Europe/Athens', 'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest', 'Central European Standard Time': 'Europe/Warsaw',
  'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik', 'FLE Standard Time': 'Europe/Helsinki',
  'E. Europe Standard Time': 'Europe/Chisinau', 'Turkey Standard Time': 'Europe/Istanbul', 'Russian Standard Time': 'Europe/Moscow',
  'Israel Standard Time': 'Asia/Jerusalem', 'Arabian Standard Time': 'Asia/Dubai', 'India Standard Time': 'Asia/Kolkata',
  'China Standard Time': 'Asia/Shanghai', 'Tokyo Standard Time': 'Asia/Tokyo', 'AUS Eastern Standard Time': 'Australia/Sydney',
  'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles', 'Atlantic Standard Time': 'America/Halifax', 'E. South America Standard Time': 'America/Sao_Paulo',
  'Cyprus Standard Time': 'Asia/Nicosia', 'Coordinated Universal Time': 'UTC',
};

/** Calendars with a TZID that matches no known zone: their times show as written, and the events are read-only. */
export const unknownZones = new WeakSet<Component>();

function zoneBlock(id: string) {
  const mozilla = /^\/[^/]+\/[^/]+\/(.+)$/u.exec(id)?.[1];
  for (const name of [id, windowsZones[id], mozilla]) {
    const block = name && tzlib_get_ical_block(name)?.[0];
    if (block) return block;
  }
}

export function zoneById(root: Component, id: string, lenient = false) {
  // ical.js recognizes UTC and GMT. Other UTC aliases need a local VTIMEZONE when reading TZID.
  const utcAlias = id === 'Etc/UTC' || windowsZones[id] === 'UTC';
  if (id === 'UTC' || id === 'GMT' || (utcAlias && !lenient)) return ICAL.Timezone.utcTimezone;
  if (id === 'floating') return ICAL.Timezone.localTimezone;
  const existing = root.getTimeZoneByID(id);
  if (existing) return existing;
  const block = zoneBlock(utcAlias ? 'UTC' : id);
  if (!block) {
    if (!lenient) throw new Error(`Unknown event time zone: ${id}`);
    unknownZones.add(root);
    return;
  }
  const component = new ICAL.Component(ICAL.parse(block));
  if (component.name !== 'vtimezone') throw new Error(`Unknown event time zone: ${id}`);
  if (component.getFirstPropertyValue('tzid') !== id) component.updatePropertyWithValue('tzid', id);
  root.addSubcomponent(component);
  return new ICAL.Timezone({ component, tzid: id });
}

export function isFloating(time: Time) {
  return time.zone === ICAL.Timezone.localTimezone;
}

/** ical.js looks up offsets by wall time. Compare an instant with the zone's UTC transitions instead. */
export function inZone(time: Time, zone: Time['zone']) {
  if (time.isDate || isFloating(time) || zone === ICAL.Timezone.localTimezone || time.zone.tzid === zone.tzid) {
    return time.convertToZone(zone);
  }
  const utc = time.convertToZone(ICAL.Timezone.utcTimezone);
  const instant = utc.toUnixTime() * 1000;
  zone.utcOffset(utc); // Expand this calendar's VTIMEZONE through the requested year.
  for (let i = zone.changes.length - 1; i >= 0; i--) {
    const { year, month, day, hour, minute, second, utcOffset } = zone.changes[i];
    if (Date.UTC(year, month - 1, day, hour, minute, second) > instant) continue;
    utc.adjust(0, 0, 0, utcOffset);
    utc.zone = zone;
    return utc;
  }
  return time.convertToZone(zone);
}

export function exactProviderTime(event: IcalEvent, name: 'dtstart' | 'dtend', occurrence: Time) {
  const property = event.component.getFirstProperty(name);
  const ownTime = property?.getFirstValue();
  const exact = property?.getParameter('x-plaindo-instant');
  if (typeof exact !== 'string' || !(ownTime instanceof ICAL.Time) || ownTime.toString() !== occurrence.toString()) return occurrence;
  const instant = new Date(exact);
  return Number.isFinite(instant.getTime()) ? ICAL.Time.fromJSDate(instant, true) : occurrence;
}

export function existsInZone(time: Time) {
  return time.isDate || isFloating(time) || time.zone === ICAL.Timezone.utcTimezone ||
    inZone(ICAL.Time.fromJSDate(time.toJSDate(), true), time.zone).toString() === time.toString();
}

export function localTime(root: Component, date: string, time: string, zone: string) {
  if (!isCalendarDate(date)) throw new Error('Choose a valid event date.');
  if (!time) return ICAL.Time.fromDateString(date);
  if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/u.test(time)) throw new Error('Choose a valid event time.');
  const normalized = time.length === 5 ? `${time}:00` : time;
  const result = zonedTime(root, `${date}T${normalized}`, zone);
  if (!existsInZone(result)) {
    throw new Error('That local time does not exist on this date. Choose another time.');
  }
  return result;
}

function zonedTime(root: Component, local: string, zone: string) {
  const result = ICAL.Time.fromDateTimeString(local);
  result.zone = zoneById(root, zone)!;
  return result;
}

/** Resolve a wall-clock boundary for calendar reads, using iCalendar's DST disambiguation. */
export function calendarInstant(date: string, time: string, zone: string, root = new ICAL.Component('vcalendar')) {
  return zonedTime(root, `${date}T${time}:00`, zone).toJSDate();
}
