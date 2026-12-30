// What the owner is told is better or worse.
// node --test supabase/tests/coaching/progress.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const P = createRequire(import.meta.url)("../../../js/progress-core.js"), C = createRequire(import.meta.url)("../../../js/coach-core.js");
const read = (f) => fs.readFileSync(new URL("../../../" + f, import.meta.url), "utf8");

const w = (week, o = {}) => ({ week, over: true, trucks: 20, miles: 40000, drive: 40000, overMin: 2000, follow: 160, stops: 4, call: 2, thanks: 3, needed: 10, done: 0, pretrip: 18, active: 37, brake: 3, yard: 2, ...o });
const BEFORE = [w("2026-12-21"), w("2026-12-28", { miles: 20000, drive: 20000, overMin: 1000, follow: 80, stops: 2 })];
const row = (ws, key) => P.progress(ws).rows.find((r) => r.key === key);

test("before the start: a starting point, no result", () => {
  const p = P.progress(BEFORE);
  assert.equal(p.ended, 0); assert.deepEqual(p.weeks, []); assert.equal(p.coaching, null);
  for (const r of p.rows) { assert.equal(r.verdict, null, r.key); assert.equal(r.now, null); assert.notEqual(r.before, null, r.key); }
  assert.deepEqual([row(BEFORE, "over").before, row(BEFORE, "follow").before], [5, 4], "added up over miles and hours, not an average of weeks");
});
test("better, worse and about the same, in the right direction", () => {
  const p = [...BEFORE, w("2027-01-04", { overMin: 1000, follow: 158, pretrip: 30, call: 4, thanks: 8, brake: 0, yard: 2, stops: 4 })], v = Object.fromEntries(P.progress(p).rows.map((r) => [r.key, r.verdict]));
  assert.deepEqual(v, { pretrip: "better", over: "better", follow: "same", call: "worse", stops: "same", thanks: "better", brake: "better", yard: "same" });
  const less = [...BEFORE, w("2027-01-04", { overMin: 4000, pretrip: 9 })]; assert.equal(row(less, "over").verdict, "worse"); assert.equal(row(less, "pretrip").verdict, "worse");
});
test("a small change is never sold as an improvement", () => {
  assert.equal(row([...BEFORE, w("2027-01-04", { overMin: 1840 })], "over").verdict, "same", "8% less");
  assert.equal(row([...BEFORE, w("2027-01-04", { overMin: 1760 })], "over").verdict, "better", "12% less");
  const m = P.METRICS.find((x) => x.key === "over"); assert.equal(P.verdict(m, 0.4, 0.2), "same", "half of almost nothing");
  assert.equal(P.verdict(m, 0, 0), "same");
});
test("the running week is shown but not judged", () => {
  const p = P.progress([...BEFORE, w("2027-01-04"), w("2027-01-11", { over: false, overMin: 0, call: 0 })]), r = p.rows.find((x) => x.key === "over");
  assert.equal(p.ended, 1); assert.equal(r.now, 5); assert.equal(r.verdict, "same"); assert.deepEqual(r.cells.map((c) => [c.week, c.over, c.value]), [["2027-01-04", true, 5], ["2027-01-11", false, 0]]);
});
test("missing numbers stay missing, they are not zero", () => {
  const ws = [...BEFORE, { week: "2027-01-04", over: true, pretrip: 25 }], p = P.progress(ws);
  assert.equal(row(ws, "pretrip").now, 25); for (const k of ["over", "follow", "call", "stops", "thanks", "brake", "yard"]) { assert.equal(row(ws, k).now, null, k); assert.equal(row(ws, k).verdict, null, k); assert.equal(row(ws, k).reached, null, k); }
  assert.equal(p.coaching, null); assert.deepEqual([P.show(P.METRICS[1], null), P.show(P.METRICS[1], 4), P.show(P.METRICS[0], 22), P.show(P.METRICS[0], 29.5)], ["", "4.0%", "22", "29.5"]);
});
test("weeks before the settings change never count for driving, only for pre-trips", () => {
  const old = [w("2026-11-30", { overMin: 20000, pretrip: 28 }), ...BEFORE];
  assert.equal(row(old, "over").before, 5); assert.equal(Math.round(row(old, "pretrip").before * 10) / 10, 21.3);
  assert.equal(P.DRIVING_FROM, C.SPEED_FROM); for (const d of [P.START, P.DRIVING_FROM, P.PRETRIPS_FROM]) assert.equal(new Date(d + "T12:00:00Z").getUTCDay(), 1, d);
});
test("goals, and coaching done", () => {
  const ws = [...BEFORE, w("2027-01-04", { overMin: 1200, pretrip: 30, done: 7 }), w("2027-01-11", { overMin: 1200, pretrip: 29, done: 9, brake: 0 })], p = P.progress(ws);
  assert.equal(row(ws, "over").reached, true); assert.equal(row(ws, "pretrip").reached, false, "29.5 is not 30"); assert.equal(row(ws, "brake").reached, true, "the last week counts"); assert.equal(row(ws, "thanks").reached, null);
  assert.deepEqual(p.coaching, { done: 16, needed: 20 });
});
test("the page: admins only, no driver names, sends nothing, and the migration matches", () => {
  const js = read("js/progress.js"), html = read("index.html"), sql = read("supabase/migrations/041_progress.sql");
  assert.doesNotMatch(js, /driver_name|functions\.invoke|fetch\(|\.insert\(|\.update\(|\.upsert\(/); assert.match(js, /if\(!isAdmin\(\)\)\{ available=false; return; \}/);
  const at = ["js/coach.js?v", "progress-core.js?v", "js/progress.js?v", "js/app.js?v"].map((s) => html.indexOf(s)); assert.ok(at.every((n, i) => n > 0 && (!i || n > at[i - 1])));
  assert.match(sql, new RegExp(`date '${P.PRETRIPS_FROM}'`)); assert.match(sql, /using \(public\.is_admin\(\)\)/); assert.match(sql, /revoke all on function/);
});
