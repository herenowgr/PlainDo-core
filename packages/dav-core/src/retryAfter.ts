// SPDX-License-Identifier: MIT
const imfDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/u;
const rfc850Date = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/u;
const asctimeDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/u;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const latestDate = 8_640_000_000_000_000;

/** A future Retry-After deadline in Unix milliseconds. Invalid or elapsed advice has no deadline. */
export function parseCalDavRetryAt(value: string | undefined, now = Date.now()): number | undefined {
  if (!Number.isFinite(now)) return;
  const header = value?.trim() ?? '';
  if (/^\d+$/u.test(header)) {
    const deadline = Math.min(now + Number(header) * 1000, latestDate);
    return deadline > now ? deadline : undefined;
  }
  const asctime = asctimeDate.exec(header);
  const parts = imfDate.exec(header) ?? rfc850Date.exec(header) ?? (asctime && [header, asctime[2], asctime[1], asctime[4], asctime[3]]);
  if (!parts) return;
  const [, day, month, year, time] = parts;
  const dayOfMonth = Number(day);
  const monthIndex = months.indexOf(month);
  const [hours, minutes, seconds] = time.split(':').map(Number);
  if (monthIndex === -1 || hours > 23 || minutes > 59 || seconds > 60) return;
  const shortYear = year.length === 2;
  const currentYear = new Date(now).getUTCFullYear();
  const limitYear = currentYear + 50;
  let fullYear = shortYear ? Math.floor(limitYear / 100) * 100 + Number(year) : Number(year);
  if (shortYear && fullYear > limitYear) fullYear -= 100;
  const date = new Date(0);
  date.setUTCFullYear(fullYear, monthIndex, dayOfMonth);
  date.setUTCHours(hours, minutes, Math.min(seconds, 59), 0);
  if (shortYear) {
    // A two-digit year that is over 50 years in the future refers to the previous century.
    const limit = new Date(now);
    limit.setUTCFullYear(limitYear);
    if (date > limit) return;
  }
  if (date.getUTCDate() !== dayOfMonth) return;
  const deadline = date.getTime() + (seconds === 60 ? 1000 : 0);
  return deadline > now ? deadline : undefined;
}

export function calDavRetryAt(status: number, header: string | undefined): number | undefined {
  if (status === 429 || status === 503) return parseCalDavRetryAt(header);
}
