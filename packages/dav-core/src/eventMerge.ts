// SPDX-License-Identifier: MIT
import ICAL from 'ical.js';
import { identity, parseCalendar } from './calendarEventEdit.ts';
import { calendarKey } from './calendarComparison.ts';

type Component = InstanceType<typeof ICAL.Component>;
type Property = InstanceType<typeof ICAL.Property>;

const stamps = new Set(['dtstamp', 'created', 'last-modified', 'sequence']);
// Dates and repetition only make sense together, so one device's version is kept as a whole.
const schedule = new Set(['dtstart', 'dtend', 'duration', 'rrule', 'rdate', 'exrule']);
const copy = (component: Component): Component => new ICAL.Component(structuredClone(component.toJSON()));
const propertyKey = (property: Property) => JSON.stringify(property.toJSON());

/** The parts of an event that merge on their own, each with a comparable value. */
function parts(event: Component) {
  const groups = new Map<string, string[]>();
  const add = (name: string, value: string) => groups.set(name, [...groups.get(name) ?? [], value]);
  for (const property of event.getAllProperties()) {
    if (stamps.has(property.name) || property.name === 'exdate') continue;
    add(schedule.has(property.name) ? 'schedule' : property.name, propertyKey(property));
  }
  for (const component of event.getAllSubcomponents()) add('components', calendarKey(component.toJSON()));
  return new Map([...groups].map(([name, values]) => [name, JSON.stringify(values.sort())]));
}

function mergeEvent(base: Component, local: Component, remote: Component): Component | undefined {
  const versions = [base, local, remote].map(parts);
  const result = copy(remote);
  for (const name of new Set(versions.flatMap((version) => [...version.keys()]))) {
    const [before, mine, theirs] = versions.map((version) => version.get(name));
    if (mine === before || mine === theirs) continue;
    if (theirs !== before) return;
    if (name === 'components') {
      result.removeAllSubcomponents();
      for (const component of local.getAllSubcomponents()) result.addSubcomponent(copy(component));
      continue;
    }
    const matches = (property: Property) => name === 'schedule' ? schedule.has(property.name) : property.name === name;
    for (const property of result.getAllProperties().filter(matches)) result.removeProperty(property);
    for (const property of local.getAllProperties().filter(matches)) {
      result.addProperty(new ICAL.Property(structuredClone(property.toJSON())));
    }
  }
  // Each device can leave out different occurrences of a series.
  const excluded = (event: Component) => new Map(event.getAllProperties('exdate').map((property) => [propertyKey(property), property]));
  const [before, mine, theirs] = [base, local, remote].map(excluded);
  for (const [key, property] of mine) {
    if (!before.has(key) && !theirs.has(key)) result.addProperty(new ICAL.Property(structuredClone(property.toJSON())));
  }
  for (const property of result.getAllProperties('exdate')) {
    const key = propertyKey(property);
    if (before.has(key) && !mine.has(key)) result.removeProperty(property);
  }
  const sequence = Math.max(...[local, remote].map((event) => Number(event.getFirstPropertyValue('sequence')) || 0));
  if (sequence) result.updatePropertyWithValue('sequence', sequence);
  const stamp = local.getFirstProperty('dtstamp');
  if (stamp) {
    result.removeAllProperties('dtstamp');
    result.addProperty(new ICAL.Property(structuredClone(stamp.toJSON())));
  }
  return result;
}

/** What identifies a component in a calendar object. */
function componentKey(component: Component, recurrence = component.getFirstPropertyValue('recurrence-id')) {
  const id = component.name === 'vtimezone' ? component.getFirstPropertyValue('tzid') : component.getFirstPropertyValue('uid');
  return JSON.stringify([component.name, String(id ?? ''), recurrence instanceof ICAL.Time ? identity(recurrence) : '']);
}

function index(root: Component) {
  const components = root.getAllSubcomponents();
  const result = new Map(components.map((component) => [componentKey(component), component]));
  return result.size === components.length ? result : undefined;
}

const comparable = (event: Component) => JSON.stringify([[...parts(event)].sort(),
  event.getAllProperties('exdate').map(propertyKey).sort()]);

/**
 * Three-way merge of one calendar object after two devices changed it. Different fields and different occurrences
 * are combined. Undefined when both changed the same part, or when one changed the schedule that the other relied on.
 */
export function mergeCalendarData(baseData: string, localData: string, remoteData: string): string | undefined {
  try {
    const [base, local, remote] = [baseData, localData, remoteData].map((data) => parseCalendar(data));
    const [before, mine, theirs] = [base, local, remote].map(index);
    if (!before || !mine || !theirs) return;
    const result = copy(remote);
    result.removeAllSubcomponents();
    const changes = { local: { schedule: false, occurrence: false }, remote: { schedule: false, occurrence: false } };
    const note = (side: 'local' | 'remote', original: Component | undefined, changed: Component | undefined) => {
      const event = original ?? changed;
      if (event?.name !== 'vevent') return;
      const excluded = (component?: Component) => JSON.stringify(component?.getAllProperties('exdate').map(propertyKey).sort());
      if (event.hasProperty('recurrence-id')) changes[side].occurrence = true;
      else {
        if (!original || !changed || parts(original).get('schedule') !== parts(changed).get('schedule')) changes[side].schedule = true;
        if (excluded(original) !== excluded(changed)) changes[side].occurrence = true;
      }
    };
    for (const key of new Set([...theirs.keys(), ...mine.keys(), ...before.keys()])) {
      const [original, device, server] = [before.get(key), mine.get(key), theirs.get(key)];
      if ((server ?? device ?? original)!.name === 'vtimezone') {
        if (server ?? device) result.addSubcomponent(copy((server ?? device)!));
        continue;
      }
      const [was, is, now] = [original, device, server].map((component) => component && comparable(component));
      if (is !== was) note('local', original, device);
      if (now !== was) note('remote', original, server);
      let merged: Component | undefined;
      if (is === was || is === now) merged = server;
      else if (now === was) merged = device;
      else {
        if (!original || !device || !server || device.name !== 'vevent') return;
        merged = mergeEvent(original, device, server);
        if (!merged) return;
      }
      if (merged) result.addSubcomponent(copy(merged));
    }
    if (changes.local.schedule && changes.remote.occurrence || changes.remote.schedule && changes.local.occurrence) return;
    // One device left out an occurrence that the other one edited.
    const collisions = (root: Component) => {
      const entries = root.getAllSubcomponents('vevent');
      const edited = new Set(entries.filter((entry) => entry.hasProperty('recurrence-id')).map((entry) => componentKey(entry)));
      const matches = new Set<string>();
      for (const entry of entries) {
        for (const property of entry.getAllProperties('exdate')) {
          for (const value of property.getValues()) {
            if (!(value instanceof ICAL.Time)) throw new Error('Invalid exclusion date.');
            const key = componentKey(entry, value);
            if (edited.has(key)) matches.add(key);
          }
        }
      }
      return matches;
    };
    const data = result.toString();
    const merged = collisions(parseCalendar(data));
    if (merged.size) {
      const existing = [base, local, remote].map(collisions);
      for (const key of merged) if (!existing.some((set) => set.has(key))) return;
    }
    return data;
  } catch { return; }
}
