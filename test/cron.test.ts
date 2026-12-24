import assert from "node:assert/strict";
import { test } from "node:test";
import { cronMatches, parseCron } from "../src/cron.ts";

const at = (s: string) => new Date(s);

test("cron fields: lists, ranges, steps", () => {
  const c = parseCron("*/15 9-17 * * 1-5");
  assert.ok(cronMatches(c, at("2026-12-14T09:30:00"))); // Monday
  assert.ok(!cronMatches(c, at("2026-12-14T09:31:00")));
  assert.ok(!cronMatches(c, at("2026-12-14T18:00:00")));
  assert.ok(!cronMatches(c, at("2026-12-13T09:30:00"))); // Sunday
  assert.ok(cronMatches(parseCron("0 0 1,15 * *"), at("2026-03-15T00:00:00")));
  assert.ok(cronMatches(parseCron("5-20/5 * * * *"), at("2026-03-15T00:20:00")));
  assert.ok(!cronMatches(parseCron("5-20/5 * * * *"), at("2026-03-15T00:25:00")));
});

test("day-of-month and day-of-week match either when both are set; 7 is Sunday", () => {
  const c = parseCron("0 9 1 * 0");
  assert.ok(cronMatches(c, at("2026-12-01T09:00:00"))); // Tuesday the 1st
  assert.ok(cronMatches(c, at("2026-12-13T09:00:00"))); // Sunday
  assert.ok(!cronMatches(c, at("2026-12-14T09:00:00")));
  assert.ok(cronMatches(parseCron("0 9 * * 7"), at("2026-12-13T09:00:00")));
});

test("a day field starting with * (e.g. */2) ANDs the day fields, as in Vixie cron", () => {
  const c = parseCron("0 9 */2 * 1"); // odd days of the month AND Mondays
  assert.ok(cronMatches(c, at("2024-01-01T09:00:00"))); // Monday, dom 1 is in */2
  assert.ok(!cronMatches(c, at("2024-01-08T09:00:00"))); // Monday, but dom 8 is not in */2
});

test("invalid expressions are rejected", () => {
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "a * * * *", "*/0 * * * *", "5-1 * * * *"]) {
    assert.throws(() => parseCron(bad), Error, bad);
  }
});
