import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCronExpression, parseTaskSchedule, RuntimeError } from "@pba/contracts/workbench";
import { computeNextRunAt } from "./schedule.ts";

test("once schedule returns target when in future and null when past or equal", () => {
  const now = Date.parse("2026-05-01T10:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "once", runAt: "2026-05-01T10:05:00.000Z" }, "UTC", now),
    "2026-05-01T10:05:00.000Z",
  );
  assert.equal(computeNextRunAt({ kind: "once", runAt: "2026-05-01T10:00:00.000Z" }, "UTC", now), null);
  assert.equal(computeNextRunAt({ kind: "once", runAt: "2026-05-01T09:59:00.000Z" }, "UTC", now), null);
});

test("interval schedule computes exact next minute offset and validates bounds", () => {
  const now = Date.parse("2026-05-01T10:00:30.450Z");
  assert.equal(
    computeNextRunAt({ kind: "interval", everyMinutes: 15 }, "UTC", now),
    "2026-05-01T10:15:30.000Z",
  );
  assert.throws(
    () => parseTaskSchedule({ kind: "interval", everyMinutes: 0 }),
    (err: unknown) => err instanceof RuntimeError && err.message === "invalid_schedule_interval",
  );
  assert.throws(
    () => parseTaskSchedule({ kind: "interval", everyMinutes: 50000 }),
    (err: unknown) => err instanceof RuntimeError && err.message === "invalid_schedule_interval",
  );
});

test("daily schedule honors IANA timezones and DST transitions", () => {
  // Asia/Shanghai is UTC+8: 09:00 local = 01:00 UTC.
  const before = Date.parse("2026-05-01T00:30:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, "Asia/Shanghai", before),
    "2026-05-01T01:00:00.000Z",
  );
  const after = Date.parse("2026-05-01T01:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, "Asia/Shanghai", after),
    "2026-05-02T01:00:00.000Z",
  );

  // America/New_York spring forward: 2026-03-08 02:00 EST -> 03:00 EDT.
  // 09:00 on 2026-03-07 is 14:00 UTC (EST = UTC-5); 09:00 on 2026-03-08 is 13:00 UTC (EDT = UTC-4).
  const dayBeforeDst = Date.parse("2026-03-07T14:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, "America/New_York", dayBeforeDst),
    "2026-03-08T13:00:00.000Z",
  );

  // Non-existent local time 02:30 during spring-forward shifts cleanly past the gap (never early).
  const beforeGap = Date.parse("2026-03-08T06:00:00.000Z"); // 01:00 EST
  const nextGap = computeNextRunAt({ kind: "daily", time: "02:30" }, "America/New_York", beforeGap);
  assert.ok(nextGap);
  assert.ok(Date.parse(nextGap) >= Date.parse("2026-03-08T07:00:00.000Z"));

  // America/New_York fall back: 2026-11-01 02:00 EDT -> 01:00 EST.
  // 09:00 on 2026-10-31 is 13:00 UTC (EDT); 09:00 on 2026-11-01 is 14:00 UTC (EST).
  const dayBeforeFallback = Date.parse("2026-10-31T13:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, "America/New_York", dayBeforeFallback),
    "2026-11-01T14:00:00.000Z",
  );
});

test("weekly schedule picks next matching weekday across week boundaries", () => {
  // 2026-05-01 is Friday (5). Schedule Mon(1) & Wed(3) at 08:30 Asia/Shanghai (00:30 UTC).
  const fridayMorning = Date.parse("2026-05-01T00:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "weekly", daysOfWeek: [1, 3], time: "08:30" }, "Asia/Shanghai", fridayMorning),
    "2026-05-04T00:30:00.000Z", // Monday May 4
  );

  // Sunday (0) at 23:00 UTC when now is Sunday 22:00 UTC -> same day.
  const sundayBefore = Date.parse("2026-05-03T22:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "weekly", daysOfWeek: [0], time: "23:00" }, "UTC", sundayBefore),
    "2026-05-03T23:00:00.000Z",
  );
  // Sunday 23:00 UTC -> wraps to next Sunday May 10.
  assert.equal(
    computeNextRunAt(
      { kind: "weekly", daysOfWeek: [0], time: "23:00" },
      "UTC",
      Date.parse("2026-05-03T23:00:00.000Z"),
    ),
    "2026-05-10T23:00:00.000Z",
  );
});

test("cron schedule handles steps, ranges, lists, weekday 7=Sun, DOM/DOW OR semantics, and leap day", () => {
  // Every 15 minutes during 09:00-17:59 Mon-Fri
  const sat = Date.parse("2026-05-02T12:00:00.000Z"); // Saturday
  assert.equal(
    computeNextRunAt({ kind: "cron", expression: "*/15 9-17 * * 1-5" }, "UTC", sat),
    "2026-05-04T09:00:00.000Z", // Monday 09:00
  );

  // Weekday 7 equals Sunday (0)
  const satEvening = Date.parse("2026-05-02T20:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "cron", expression: "30 8 * * 7" }, "UTC", satEvening),
    "2026-05-03T08:30:00.000Z",
  );

  // Vixie DOM + DOW OR semantics: 15th of month OR Monday
  const friMay1 = Date.parse("2026-05-01T10:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "cron", expression: "0 9 15 * 1" }, "UTC", friMay1),
    "2026-05-04T09:00:00.000Z", // Monday May 4 comes before May 15
  );

  // Leap day: 2028 is a leap year
  const after2026 = Date.parse("2026-03-01T00:00:00.000Z");
  assert.equal(
    computeNextRunAt({ kind: "cron", expression: "0 0 29 2 *" }, "UTC", after2026),
    "2028-02-29T00:00:00.000Z",
  );

  // Invalid cron expressions rejected
  for (const bad of ["* * *", "60 * * * *", "* 25 * * *", "*/0 * * * *", "5-2 * * * *", "abc * * * *"]) {
    assert.throws(
      () => parseCronExpression(bad),
      (err: unknown) => err instanceof RuntimeError && err.message === "invalid_cron_expression",
      `expected rejection for "${bad}"`,
    );
  }
});
