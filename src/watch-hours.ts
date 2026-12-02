/**
 * When a chat may be told of what changed in a repository it watches (RFC #231 §8): a tenant's working hours, in an
 * IANA time zone of its own (never a fixed offset, so that a zone's own changes are kept). What is new is said at once;
 * updates only within these hours, and what came outside them waits for the next window.
 */

export type WorkHours = { zone: string; days: number[]; from: number; to: number };

/** Weekdays, 9:00 to 19:00, Beijing time. */
export const DEFAULT_WORK_HOURS: WorkHours = { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5], from: 9, to: 19 };

/** Whether these are hours one can count by: a zone the runtime knows, days of the week (1 Monday … 7 Sunday), whole hours within a day. */
export function validHours(value: unknown): value is WorkHours {
  const hours = value as WorkHours;
  if (!hours || typeof hours.zone !== "string" || !Array.isArray(hours.days) || !Number.isInteger(hours.from) || !Number.isInteger(hours.to)) return false;
  if (hours.days.length === 0 || !hours.days.every((each) => Number.isInteger(each) && each >= 1 && each <= 7)) return false;
  if (hours.from < 0 || hours.to > 24 || hours.from >= hours.to) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: hours.zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** The day of the week and the minute of the day at a moment, in a zone. */
function local(at: number, zone: string): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (type: string) => parts.find((each) => each.type === type)?.value ?? "";
  return { day: WEEKDAY[get("weekday")] ?? 0, minute: Number(get("hour")) * 60 + Number(get("minute")) };
}

/** Whether a moment falls within the hours. */
export function withinHours(at: number, hours: WorkHours): boolean {
  const { day, minute } = local(at, hours.zone);
  return hours.days.includes(day) && minute >= hours.from * 60 && minute < hours.to * 60;
}

/**
 * The first moment, from `at` on, that falls within the hours: `at` itself where it does. Looked for minute by minute
 * past the next whole hour boundaries (a zone may shift by half an hour), at most eight days ahead.
 */
export function nextWithin(at: number, hours: WorkHours): number {
  if (withinHours(at, hours)) return at;
  const MINUTE = 60_000;
  let t = Math.ceil(at / MINUTE) * MINUTE;
  for (let i = 0; i < 8 * 24 * 4; i++) {
    if (withinHours(t, hours)) {
      // (The very first minute of the window, not a quarter-hour into it.)
      while (withinHours(t - MINUTE, hours)) t -= MINUTE;
      return t;
    }
    t += 15 * MINUTE;
  }
  return at + 8 * 24 * 3_600_000;
}

/**
 * Until when something that came at `receivedAt` may still be said (RFC #231 §10.1 b): a day of its own, counted from
 * the first working hours after it came, so that what comes on a Friday evening is still due on Monday morning. The one
 * rule every step holds an update to: taking it in, handing it on, judging it, sending it, and summing it up.
 */
export const dueBy = (receivedAt: number, hours: WorkHours): number => nextWithin(receivedAt, hours) + 24 * 3_600_000;
