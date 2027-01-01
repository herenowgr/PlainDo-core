// SPDX-License-Identifier: MIT
// Only the iCalendar objects exposed by DAV. Importing ical.js 2.2.1 declarations
// here also pulls its unrelated vCard types into every NodeNext consumer.
declare namespace ICAL {
  class Timezone {
    tzid: string;
    utcOffset(time: Time): number;
  }
  class Time {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    isDate: boolean;
    zone: Timezone;
    clone(): Time;
    compare(other: Time): number;
    convertToZone(zone: Timezone): Time;
    toJSDate(): Date;
    toUnixTime(): number;
    toICALString(): string;
    toString(): string;
  }
  class Property {
    readonly name: string;
    readonly type: string;
    getParameter(name: string): string | string[] | undefined;
    getFirstParameter(name: string): string | undefined;
    getFirstValue(): unknown;
    getValues(): unknown[];
    toICALString(): string;
  }
  class Component {
    readonly name: string;
    getFirstSubcomponent(name?: string): Component | null;
    getAllSubcomponents(name?: string): Component[];
    hasProperty(name: string): boolean;
    getFirstProperty(name?: string): Property | null;
    getAllProperties(name?: string): Property[];
    getFirstPropertyValue(name?: string): unknown;
    getTimeZoneByID(id: string): Timezone | null;
    updatePropertyWithValue(name: string, value: unknown): Property;
    addPropertyWithValue(name: string, value: unknown): Property;
    removeProperty(property: string | Property): boolean;
    removeAllProperties(name?: string): boolean;
    addSubcomponent(component: Component): Component;
    removeSubcomponent(component: string | Component): boolean;
    toJSON(): unknown[];
    toString(): string;
  }
  class Event {
    component: Component;
    startDate: Time;
    endDate: Time;
  }
  class Period {
    start: Time;
    getEnd(): Time;
  }
}
export default ICAL;
