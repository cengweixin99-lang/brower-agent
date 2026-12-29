import {
  parseCronExpression,
  parseTaskSchedule,
  type TaskSchedule,
  validateTimezone,
} from "@pba/contracts/workbench";

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dayOfWeek: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATTER_CACHE = 64;

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    if (FORMATTER_CACHE.size >= MAX_FORMATTER_CACHE) {
      const oldest = FORMATTER_CACHE.keys().next().value;
      if (oldest) FORMATTER_CACHE.delete(oldest);
    }
    FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

export function defaultTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) {
      validateTimezone(resolved);
      return resolved;
    }
  } catch {
    // Fall back to UTC if the host timezone cannot be resolved.
  }
  return "UTC";
}

export function getZonedParts(utcMs: number, timeZone: string): ZonedDateTimeParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayOfWeek = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) === 24 ? 0 : Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
    else if (part.type === "weekday") dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, dayOfWeek };
}

function timezoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = getZonedParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  return asUtc - utcMs;
}

function sameWallMinute(
  parts: ZonedDateTimeParts,
  wall: { year: number; month: number; day: number; hour: number; minute: number },
): boolean {
  return (
    parts.year === wall.year &&
    parts.month === wall.month &&
    parts.day === wall.day &&
    parts.hour === wall.hour &&
    parts.minute === wall.minute
  );
}

export function zonedWallToUtcMs(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): number {
  const desiredAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  const offset1 = timezoneOffsetMs(desiredAsUtc, timeZone);
  const candidate1 = desiredAsUtc - offset1;
  const offset2 = timezoneOffsetMs(candidate1, timeZone);
  const candidate2 = desiredAsUtc - offset2;

  const p1 = getZonedParts(candidate1, timeZone);
  const p2 = getZonedParts(candidate2, timeZone);
  const match1 = sameWallMinute(p1, wall);
  const match2 = sameWallMinute(p2, wall);

  if (match1 && match2) return Math.min(candidate1, candidate2);
  if (match2) return candidate2;
  if (match1) return candidate1;

  // DST spring-forward gap: wall time does not exist locally.
  // Pick the later candidate (post-gap) so the job never fires early before the transition.
  const asUtc2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, 0, 0);
  if (asUtc2 < desiredAsUtc) return candidate1;
  return candidate2;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number; dayOfWeek: number } {
  const date = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    dayOfWeek: date.getUTCDay(),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseHourMinute(time: string): { hour: number; minute: number } {
  const [h, m] = time.split(":");
  return { hour: Number(h), minute: Number(m) };
}

function nextGreaterOrEqual(values: ReadonlySet<number>, current: number, max: number): number | null {
  for (let v = current; v <= max; v++) {
    if (values.has(v)) return v;
  }
  return null;
}

function nextCronRunMs(expression: string, timeZone: string, afterMs: number): number | null {
  const cron = parseCronExpression(expression);
  const startMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const initial = getZonedParts(startMs, timeZone);

  let year = initial.year;
  let month = initial.month;
  let day = initial.day;
  let hour = initial.hour;
  let minute = initial.minute;

  const maxYear = initial.year + 4;
  for (let guard = 0; guard < 20_000 && year <= maxYear; guard++) {
    if (!cron.month.values.has(month)) {
      const nextMonth = nextGreaterOrEqual(cron.month.values, month + 1, 12);
      if (nextMonth !== null) {
        month = nextMonth;
      } else {
        year++;
        month = nextGreaterOrEqual(cron.month.values, 1, 12) ?? 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const dim = daysInMonth(year, month);
    if (day > dim) {
      month++;
      if (month > 12) {
        year++;
        month = 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const domMatches = cron.dayOfMonth.values.has(day);
    const dowMatches = cron.dayOfWeek.values.has(dow);
    const dayMatches =
      !cron.dayOfMonth.wildcard && !cron.dayOfWeek.wildcard
        ? domMatches || dowMatches
        : domMatches && dowMatches;

    if (!dayMatches) {
      day++;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!cron.hour.values.has(hour)) {
      const nextHour = nextGreaterOrEqual(cron.hour.values, hour + 1, 23);
      if (nextHour !== null) {
        hour = nextHour;
        minute = 0;
      } else {
        day++;
        hour = 0;
        minute = 0;
      }
      continue;
    }

    if (!cron.minute.values.has(minute)) {
      const nextMinute = nextGreaterOrEqual(cron.minute.values, minute + 1, 59);
      if (nextMinute !== null) {
        minute = nextMinute;
      } else {
        hour++;
        minute = 0;
        if (hour > 23) {
          day++;
          hour = 0;
        }
      }
      continue;
    }

    const candidateUtc = zonedWallToUtcMs({ year, month, day, hour, minute }, timeZone);
    if (candidateUtc > afterMs) {
      return candidateUtc;
    }

    // Advance one minute if DST fold/gap mapped back <= afterMs.
    minute++;
    if (minute > 59) {
      minute = 0;
      hour++;
      if (hour > 23) {
        hour = 0;
        day++;
      }
    }
  }

  return null;
}

export function computeNextRunAt(schedule: TaskSchedule, timeZone: string, afterMs: number): string | null {
  const validatedSchedule = parseTaskSchedule(schedule);
  const validatedTz = validateTimezone(timeZone);

  if (validatedSchedule.kind === "once") {
    const targetMs = Date.parse(validatedSchedule.runAt);
    return targetMs > afterMs ? new Date(targetMs).toISOString() : null;
  }

  if (validatedSchedule.kind === "interval") {
    const baseMs = Math.floor(afterMs / 1000) * 1000;
    return new Date(baseMs + validatedSchedule.everyMinutes * 60_000).toISOString();
  }

  if (validatedSchedule.kind === "daily") {
    const { hour, minute } = parseHourMinute(validatedSchedule.time);
    const localNow = getZonedParts(afterMs, validatedTz);
    for (let offsetDays = 0; offsetDays <= 2; offsetDays++) {
      const targetDate = addCalendarDays(localNow.year, localNow.month, localNow.day, offsetDays);
      const candidate = zonedWallToUtcMs(
        { year: targetDate.year, month: targetDate.month, day: targetDate.day, hour, minute },
        validatedTz,
      );
      if (candidate > afterMs) return new Date(candidate).toISOString();
    }
    return null;
  }

  if (validatedSchedule.kind === "weekly") {
    const { hour, minute } = parseHourMinute(validatedSchedule.time);
    const daySet = new Set(validatedSchedule.daysOfWeek);
    const localNow = getZonedParts(afterMs, validatedTz);
    for (let offsetDays = 0; offsetDays <= 8; offsetDays++) {
      const targetDate = addCalendarDays(localNow.year, localNow.month, localNow.day, offsetDays);
      if (!daySet.has(targetDate.dayOfWeek)) continue;
      const candidate = zonedWallToUtcMs(
        { year: targetDate.year, month: targetDate.month, day: targetDate.day, hour, minute },
        validatedTz,
      );
      if (candidate > afterMs) return new Date(candidate).toISOString();
    }
    return null;
  }

  const nextMs = nextCronRunMs(validatedSchedule.expression, validatedTz, afterMs);
  return nextMs === null ? null : new Date(nextMs).toISOString();
}
