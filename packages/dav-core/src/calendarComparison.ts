// SPDX-License-Identifier: MIT
import ICAL from 'ical.js';
import { parseCalendar } from './calendarEvents.ts';

type CalendarComponent = [name: string, properties: [name: string, ...unknown[]][], children: CalendarComponent[]];

function normalizedComponent([name, properties, children]: CalendarComponent): CalendarComponent {
  // Servers may rearrange properties and component types when serializing the same iCalendar data.
  const byName = (left: [string, ...unknown[]], right: [string, ...unknown[]]) => left[0].localeCompare(right[0]);
  return [name, [...properties].sort(byName), children.map(normalizedComponent).sort(byName)];
}

function normalizedCalendar(data: string) {
  return calendarKey(ICAL.parse(data));
}

export function calendarKey(component: CalendarComponent) {
  return JSON.stringify(normalizedComponent(component), (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([first], [second]) => first.localeCompare(second)))
      : value);
}

export function sameCalendarData(first: string | null, second: string | null) {
  if (first === second) return true;
  if (first === null || second === null) return false;
  try { return normalizedCalendar(first) === normalizedCalendar(second); }
  catch { return false; }
}

const serverEventProperties = ['dtstamp', 'created', 'last-modified', 'sequence'];
const defaultEventProperties = { class: 'PUBLIC', priority: 0, transp: 'OPAQUE' };
const seriesProperties = ['rrule', 'rdate', 'exrule', 'exdate'];

// Open-Xchange rewrites event metadata after a PUT and can omit the response ETag.
// Compare the receipt without weakening the comparison of previously stored versions.
export function matchesOpenXchangeWrite(received: string | null, sent: string | null) {
  if (!received || !sent) return false;
  try {
    const root = parseCalendar(received);
    if (!String(root.getFirstPropertyValue('prodid') ?? '').startsWith('-//Open-Xchange//')) return false;
    const submitted = parseCalendar(sent);
    const sentAlarms = submitted.getFirstSubcomponent('vevent')?.getAllSubcomponents('valarm') ?? [];
    const savedAlarms = root.getFirstSubcomponent('vevent')?.getAllSubcomponents('valarm') ?? [];
    const unassigned = sentAlarms.filter((alarm) => !alarm.hasProperty('uid')).map((alarm) => calendarKey(alarm.toJSON()));
    const known = sentAlarms.filter((alarm) => alarm.hasProperty('uid')).map((alarm) => calendarKey(alarm.toJSON()));
    for (const alarm of savedAlarms) {
      if (known.includes(calendarKey(alarm.toJSON()))) continue;
      const uids = alarm.getAllProperties('uid');
      const value = uids[0]?.getFirstValue();
      if (uids.length !== 1 || typeof value !== 'string' || Object.keys(uids[0].jCal[1]).length ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value)) continue;
      alarm.removeProperty(uids[0]);
      const corresponding = unassigned.indexOf(calendarKey(alarm.toJSON()));
      if (corresponding >= 0) unassigned.splice(corresponding, 1);
      else alarm.addProperty(uids[0]);
    }
    const fingerprint = (calendar: typeof root) => {
      const entries = calendar.getAllSubcomponents('vevent');
      if (entries.length !== 1) return;
      const [event] = entries;
      if (!event.getFirstPropertyValue('uid') || event.hasProperty('recurrence-id')) return;
      if (calendar.hasProperty('method') || event.hasProperty('attendee') || event.hasProperty('organizer')) return;
      if (event.getAllProperties().some((property) => property.name !== 'dtstart' && property.name !== 'dtend' && property.getParameter('tzid')) ||
          event.getAllSubcomponents().some((component) => component.getAllProperties().some((property) => property.getParameter('tzid')))) return;
      const times = ['dtstart', 'dtend'].map((name) => {
        // Without DTEND or DURATION, an event with a start time ends when it starts.
        const property = event.getFirstProperty(name) ?? (event.hasProperty('duration') ? null : event.getFirstProperty('dtstart'));
        const value = property?.getFirstValue();
        if (!(value instanceof ICAL.Time)) return;
        const tzid = property?.getParameter('tzid');
        if (typeof tzid !== 'string') return value.toString();
        const zone = calendar.getTimeZoneByID(tzid);
        if (!zone) return;
        const zoned = value.clone();
        zoned.zone = zone;
        return zoned.toJSDate().toISOString();
      });
      if (times.some((value) => !value)) return;
      // Matching initial instants is insufficient for a series in a named zone. Compare its
      // time zone rules as well as its recurrence properties, including EXDATE and RDATE.
      const repeats = seriesProperties.some((name) => event.hasProperty(name));
      const usesNamedZone = ['dtstart', 'dtend'].some((name) => event.getFirstProperty(name)?.getParameter('tzid'));
      if (!repeats || !usesNamedZone) calendar.removeAllSubcomponents('vtimezone');
      calendar.removeAllProperties('prodid');
      if (times[0] === times[1]) event.removeAllProperties('dtend');
      for (const name of serverEventProperties) event.removeAllProperties(name);
      for (const [name, defaultValue] of Object.entries(defaultEventProperties)) {
        const properties = event.getAllProperties(name);
        if (properties.length === 1 && properties[0].getFirstValue() === defaultValue &&
            Object.keys(properties[0].jCal[1]).length === 0) event.removeProperty(properties[0]);
      }
      const alarms = event.getAllSubcomponents('valarm');
      event.removeAllSubcomponents('valarm');
      alarms.sort((a, b) => calendarKey(a.toJSON()).localeCompare(calendarKey(b.toJSON())));
      for (const alarm of alarms) event.addSubcomponent(alarm);
      return JSON.stringify([times, calendarKey(calendar.toJSON())]);
    };
    const expected = fingerprint(submitted);
    return expected !== undefined && fingerprint(root) === expected;
  } catch { return false; }
}
