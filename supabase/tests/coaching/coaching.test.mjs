// Weekly coaching: the rules, and the weekly numbers samsara-poll saves.
// node --test supabase/tests/coaching/coaching.test.mjs
import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { db, texts, reset, settle, poll, samsara, POLL_KEY } from "../samsara/fake-backend.mjs";
import { addDays, chicagoMidnight, parseWeek, weekStarts, WEEKS_FROM } from "../../functions/_shared/samsara.ts";
const C = createRequire(import.meta.url)("../../../js/coach-core.js"), LESSONS = createRequire(import.meta.url)("../../../js/coach-lessons.js");

// ── rules ──
const ev = (o) => ({ ...Object.fromEntries(C.EVENTS.map((k) => [k, 0])), ...o });
const week = (o = {}, e = {}) => ({ start: "2026-12-28", mine: true, over: true, miles: 2000, driveMin: 2000, light: 0, moderate: 0, heavy: 0, events: ev(e), ...o });
const act = (o, e, last) => C.decide(week(o, e), last);

test("the approved rules are the ones in use", () => assert.deepEqual(C.RULES, { minMiles: 500, callDrowsy: 1, callPhone: 3, callBelt: 3, tipSpeedPct: 5, tipFollowPer1000: 5, tipInattentive: 5, thanksMiles: 1000, thanksSpeedPct: 3, thanksFollowPer1000: 3, thanksHarsh: 1 }));
test("danger goes to a call, whatever else is good, also in a short week", () => {
  for (const e of [{ drowsy: 1 }, { phone: 3 }, { belt: 3 }]) { assert.equal(act({}, e).action, "call"); assert.equal(act({ miles: 100, driveMin: 100, over: false }, e).action, "call"); }
  const r = act({}, { phone: 25, belt: 12, drowsy: 1 }, week({ start: "2026-12-21" }, { drowsy: 7 }));
  assert.equal(r.topic, "phone"); assert.equal(r.why, "Phone use 25 times, no seat belt 12 times, drowsy 1 time (7 the week before).");
});
test("the biggest problem picks the lesson; one phone alert is a tip", () => {
  assert.deepEqual([act({ light: 400 }, { following: 12 }).topic, act({ light: 110 }, { following: 40 }).topic, act({}, { phone: 1 }).topic, act({}, { inattentive: 6 }).topic], ["speed", "space", "phone", "phone"]);
});
test("thanks needs a clean week that is over", () => {
  assert.equal(act({ light: 20 }, { following: 2, brake: 1 }).action, "thanks");
  for (const e of [{ rolling: 1 }, { red: 1 }, { inattentive: 1 }, { brake: 1, turn: 1 }]) assert.equal(act({}, e).action, "summary", JSON.stringify(e));
  assert.equal(act({ over: false }).action, "summary"); assert.equal(act({ miles: 700 }).action, "summary");
});
test("a week with two drivers, missing or old numbers judges nobody", () => {
  const part = ev({}); delete part.drowsy;
  for (const w of [undefined, week({ mine: false }, { phone: 9 }), week({ events: part }), week({ events: null }), week({ light: NaN }), week({ driveMin: 0 }), week({ start: "2026-12-14", light: 900 })]) assert.equal(C.decide(w).action, "none");
  assert.equal(act({}, {}, week({ mine: false })).before, null, "someone else's week is not compared");
});
test("who had the truck: all of the week, or nobody", () => {
  const p = [{ driver_name: "A", from_at: "2026-12-01T00:00:00Z", to_at: "2026-12-24T15:00:00Z" }, { driver_name: "B", from_at: "2026-12-24T15:00:00Z", to_at: null }];
  const own = (a, b) => C.ownerOf(p, a, b)?.driver_name ?? null;
  assert.deepEqual([own("2026-12-14T06:00:00Z", "2026-12-21T06:00:00Z"), own("2026-12-21T06:00:00Z", "2026-12-28T06:00:00Z"), own("2026-12-28T06:00:00Z", "2027-01-04T06:00:00Z")], ["A", null, "B"]);
  assert.equal(C.ownerOf([], "2026-12-28", "2027-01-04"), null);
});
test("texts to copy: one message each, plain letters, none for a call", () => {
  for (const [o, e] of [[{ light: 999, miles: 12345 }, {}], [{}, { following: 100 }], [{}, { phone: 2 }], [{}, { inattentive: 99 }], [{}, { belt: 2 }], [{ miles: 12345 }, {}]]) {
    const t = C.readyText("Christopher", act(o, e)); assert.ok(t.length <= 153, t.length + " " + t); assert.match(t, /^[\x20-\x7E]+$/); assert.doesNotMatch(t, /insur|undefined|null|NaN/i);
  }
  assert.equal(C.readyText("Sam", act({}, { drowsy: 2 })), null); assert.equal(C.readyText("Sam", act({}, { rolling: 1 })), null);
  assert.deepEqual(Object.keys(LESSONS).sort(), ["belt", "phone", "space", "speed", "tired"]);
});

// ── weekly numbers ──
const T = "2026-12-30T16:00:00Z";        // Wednesday, 10 AM in Chicago
const at = (iso) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) }); };
const round = async () => { const r = await (await poll(new Request("http://x/", { method: "POST", headers: { "x-poll-key": POLL_KEY }, body: "{}" }))).json(); await settle(); return r; };
const score = (id, o = {}) => ({ vehicleId: id, vehicleScore: 99, driveDistanceMeters: 3_218_688, driveTimeMilliseconds: 120_000_000,
  behaviors: [{ behaviorType: "followingDistanceModerate", count: 3 }, { behaviorType: "followingDistanceSevere", count: 2 }, { behaviorType: "mobileUsage", count: 4 }, { behaviorType: "smoking", count: 9 }],
  speeding: [{ speedingType: "light", durationMilliseconds: 6_000_000 }, { speedingType: "severe", durationMilliseconds: 60_000 }, { speedingType: "maxSpeed", durationMilliseconds: 90_000_000 }], ...o });
beforeEach(() => { reset(); samsara.trucks = [{ id: "s1", name: "10001" }, { id: "s2", name: "10002" }, { id: "s9", name: "77777" }]; });
afterEach(() => mock.timers.reset());
const rows = () => db.coach_weeks.map((w) => [w.truck_number, w.week_start, w.miles, w.final]);

test("weeks: Monday to Sunday in Chicago, not before the settings change, also when the clocks change", () => {
  assert.deepEqual(weekStarts(new Date(T)), ["2026-12-28", "2026-12-21"]);
  assert.deepEqual(weekStarts(new Date("2027-01-04T05:30:00Z")).slice(0, 1), ["2026-12-28"], "Sunday 11:30 PM in Chicago is still the old week");
  assert.equal(weekStarts(new Date("2027-03-01T18:00:00Z")).length, 5);
  assert.deepEqual([chicagoMidnight("2026-12-28"), chicagoMidnight("2027-03-15"), chicagoMidnight("2027-11-08")], ["2026-12-28T06:00:00.000Z", "2027-03-15T05:00:00.000Z", "2027-11-08T06:00:00.000Z"]);
  assert.equal(addDays("2026-12-28", 7), "2027-01-04"); assert.equal(WEEKS_FROM, C.SPEED_FROM); assert.equal(new Date(WEEKS_FROM + "T12:00:00Z").getUTCDay(), 1);
});
test("one truck's week: max speed is not counted twice, and what we cannot read is not zero", () => {
  const names = new Map([["s1", "10001"]]), w = parseWeek(score("s1"), names);
  assert.deepEqual([w.truck_number, w.miles, w.drive_min, w.light_min, w.moderate_min, w.heavy_min], ["10001", 2000, 2000, 100, 0, 1]);
  assert.deepEqual(w.events, { following: 5, phone: 4, belt: 0, drowsy: 0, inattentive: 0, brake: 0, turn: 0, rolling: 0, red: 0 }); assert.deepEqual(Object.keys(w.events).sort(), [...C.EVENTS].sort());
  for (const bad of [null, {}, score("s5"), score("s1", { behaviors: undefined }), score("s1", { speeding: null }), score("s1", { driveTimeMilliseconds: "x" }), score("s1", { behaviors: [{ behaviorType: "drowsy" }] }), score("s1", { speeding: [{ speedingType: "light" }] })]) assert.equal(parseWeek(bad, names), null, JSON.stringify(bad));
});
test("poll: both weeks are saved, foreign trucks are not, and nobody is texted", async () => {
  at(T); samsara.weeks = { "2026-12-28": [score("s1"), score("s9")], "2026-12-21": [score("s1"), score("s2")] };
  assert.equal((await round()).weeks, 3);
  assert.deepEqual(rows().sort(), [["10001", "2026-12-21", 2000, true], ["10001", "2026-12-28", 2000, false], ["10002", "2026-12-21", 2000, true]]);
  const q = samsara.asked.filter((a) => a.url.pathname === "/safety-scores/vehicles").map((a) => [a.url.searchParams.get("startTime"), a.url.searchParams.get("endTime")]);
  assert.deepEqual(q, [["2026-12-28T06:00:00.000Z", "2026-12-30T16:00:00.000Z"], ["2026-12-21T06:00:00.000Z", "2026-12-28T06:00:00.000Z"]]);
  assert.equal(texts.length, 0);
});
test("poll: every 3 hours; a finished week is read once more after 36 hours, then left alone", async () => {
  at("2027-01-04T07:00:00Z"); samsara.weeks = { "2026-12-28": [score("s1")] }; await round();      // Monday 1 AM: just over
  assert.deepEqual(rows(), [["10001", "2026-12-28", 2000, false]]);
  at("2027-01-04T08:00:00Z"); assert.equal((await round()).weeks, null, "an hour later: not yet");
  at("2027-01-05T19:00:00Z"); samsara.weeks["2026-12-28"][0].driveDistanceMeters *= 2; await round();
  assert.deepEqual(rows(), [["10001", "2026-12-28", 4000, true]], "late trips are in, one row");
  at("2027-01-05T23:00:00Z"); samsara.asked.length = 0; await round();
  assert.ok(!samsara.asked.some((a) => a.url.search.includes("startTime=2026-12-28") && a.url.pathname.includes("scores")));
});
test("poll: a problem here is named, tried again, and never stops the alerts", async () => {
  at(T); samsara.weeksDown = true; samsara.pages = [[{ id: "e1", startMs: T, createdAtTime: T, eventState: "needsReview", asset: { id: "s1", name: "10001" }, behaviorLabels: [{ label: "RollingStop" }] }]];
  const r = await round(), c = db.samsara_config[0];
  assert.deepEqual([r.ok, r.added, r.weeks, c.last_poll_error, c.weeks_read_at], [true, 1, null, null, null]); assert.ok(c.weeks_error);
  samsara.weeksDown = false; samsara.weeks = { "2026-12-28": [score("s1")] }; assert.equal((await round()).weeks, 1); assert.equal(c.weeks_error, null);
});
test("the page: loaded in order, admins only, sends nothing", () => {
  const read = (f) => fs.readFileSync(new URL("../../../" + f, import.meta.url), "utf8"), html = read("index.html"), js = read("js/coach.js");
  const order = ["coach-core.js?v", "coach-lessons.js?v", "js/coach.js?v", "js/app.js?v"].map((s) => html.indexOf(s)); assert.ok(order.every((n, i) => n > 0 && (!i || n > order[i - 1])));
  assert.doesNotMatch(js, /functions\.invoke|fetch\(|\/send/); assert.match(js, /if\(!isAdmin\(\)\)\{ available=false; return; \}/);
});
