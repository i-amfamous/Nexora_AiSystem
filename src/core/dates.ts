/** Date helpers shared by tasks, invoices, analytics and the scheduler. All
 * calendar dates are handled as YYYY-MM-DD strings in the business time zone. */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Today's calendar date in an IANA time zone (falls back to UTC). */
export function todayIn(timeZone = 'UTC', now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: cleanZone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Hour of the day (0-23) in an IANA time zone. */
export function hourIn(timeZone = 'UTC', now = new Date()): number {
  try {
    const value = new Intl.DateTimeFormat('en-GB', { timeZone: cleanZone(timeZone), hour: '2-digit', hourCycle: 'h23' }).format(now);
    return Number(value);
  } catch {
    return now.getUTCHours();
  }
}

/** Accepts "Africa/Accra (GMT+0)" as stored by the settings screen. */
export function cleanZone(timeZone: string): string {
  return String(timeZone || 'UTC').split(' ')[0] || 'UTC';
}

export function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Turn a due date typed or picked in the UI into YYYY-MM-DD. Accepts ISO dates,
 * full timestamps, "Today", "Tomorrow" and short forms such as "28 Nov".
 * Returns '' when the value cannot be understood.
 */
export function parseDueDate(value: unknown, today = new Date().toISOString().slice(0, 10)): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text.slice(0, 10);
  const lower = text.toLowerCase();
  if (lower === 'today') return today;
  if (lower === 'tomorrow') return addDays(today, 1);
  const match = /^(\d{1,2})\s+([a-z]{3})[a-z]*\.?(?:\s+(\d{4}))?$/i.exec(text);
  if (match) {
    const month = MONTHS.indexOf(match[2].toLowerCase());
    if (month === -1) return '';
    const year = match[3] ? Number(match[3]) : Number(today.slice(0, 4));
    const day = Number(match[1]);
    const candidate = new Date(Date.UTC(year, month, day));
    if (candidate.getUTCMonth() !== month) return '';
    return candidate.toISOString().slice(0, 10);
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString().slice(0, 10);
}

/** Short display form used across the UI, for example "28 Nov 2026". */
export function displayDate(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return isoDate;
  const date = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
