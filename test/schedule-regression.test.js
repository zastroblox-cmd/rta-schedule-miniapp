const test = require("node:test");
const assert = require("node:assert/strict");
const { getWeekType, validDateString } = require("../lib/schedule-utils");
const {
  SCHEDULE_REPORT_TYPES,
  isValidLessonTime,
  summarizeScheduleReports,
  isCancellationAlertThresholdReached
} = require("../lib/schedule-reports");

test("week type alternates around the configured October 2026 anchor", () => {
  assert.equal(getWeekType("2026-10-12"), "B");
  assert.equal(getWeekType("2026-10-18"), "B");
  assert.equal(getWeekType("2026-10-19"), "A");
  assert.equal(getWeekType("2026-10-25"), "A");
  assert.equal(getWeekType("2026-10-26"), "B");
  assert.equal(getWeekType("2026-11-02"), "A");
});

test("date validation accepts real calendar dates only", () => {
  for (const date of ["2026-11-29", "2024-02-29", "2000-01-01"]) {
    assert.equal(validDateString(date), true, date);
  }
  for (const date of ["", "2026-02-29", "2026-13-01", "2026-04-31", "2026-1-01", "2026-01-01T00:00:00Z", null, 20261129]) {
    assert.equal(validDateString(date), false, String(date));
  }
});

test("lesson time accepts only 24-hour HH:MM", () => {
  for (const value of ["00:00", "08:30", "23:59"]) assert.equal(isValidLessonTime(value), true, value);
  for (const value of ["24:00", "12:60", "8:30", "12.30", "", null]) assert.equal(isValidLessonTime(value), false, String(value));
});

test("schedule report aggregation groups by lesson start time and counts cancellation reports", () => {
  const result = summarizeScheduleReports([
    { starts_at: "12:20:00", report_type: "cancelled", updated_at: "2026-11-29T10:00:00Z" },
    { starts_at: "12:20:00", report_type: "cancelled", updated_at: "2026-11-29T10:02:00Z" },
    { starts_at: "12:20:00", report_type: "room", updated_at: "2026-11-29T10:03:00Z" },
    { starts_at: "08:30:00", report_type: "teacher", updated_at: "2026-11-29T09:00:00Z" }
  ]);
  assert.deepEqual(result.map(x => x.starts_at), ["08:30", "12:20"]);
  assert.equal(result[1].report_count, 3);
  assert.equal(result[1].cancelled_count, 2);
  assert.deepEqual(result[1].report_type_counts, { cancelled: 2, room: 1 });
  assert.equal(result[1].latest_at, "2026-11-29T10:03:00Z");
  assert.deepEqual(summarizeScheduleReports(null), []);
});

test("possible cancellation alert requires three cancellation reports", () => {
  assert.equal(isCancellationAlertThresholdReached({ cancelled_count: 0 }), false);
  assert.equal(isCancellationAlertThresholdReached({ cancelled_count: 2 }), false);
  assert.equal(isCancellationAlertThresholdReached({ cancelled_count: 3 }), true);
  assert.equal(isCancellationAlertThresholdReached({ cancelled_count: "3" }), true);
  assert.equal(isCancellationAlertThresholdReached(null), false);
});

test("report type allowlist is explicit and excludes arbitrary values", () => {
  assert.deepEqual([...SCHEDULE_REPORT_TYPES].sort(), ["cancelled", "moved", "other", "room", "teacher"]);
  assert.equal(SCHEDULE_REPORT_TYPES.has("DROP TABLE"), false);
});
