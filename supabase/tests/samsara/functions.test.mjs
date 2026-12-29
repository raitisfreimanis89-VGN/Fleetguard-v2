// node --test supabase/tests/samsara/      (real function code, fake database and SMS bot)
import test, { afterEach, beforeEach, mock } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { db, texts, bot, reset, settle, webhook, inbox, poll, samsara, POLL_KEY } from "./fake-backend.mjs";
import { AUTO, fillParts, pickAuto } from "../../functions/_shared/samsara.ts";

const post = async (h, body, headers = {}) => {
  const r = await h(new Request("http://x/", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { status: r.status, ...(await r.json()) };
};
const act = (action, body = {}, who = "admin") => post(inbox, { action, ...body }, who ? { Authorization: "Bearer " + who } : {});
let key;
const sam = (body, k = key) => post(webhook, body, k ? { "X-FleetGuard-Key": k } : {});
const speeding = (truck = "10001", over = 24.14, start = "2026-12-29T14:54:00Z") => ({ eventType: "SpeedingEventEnded", eventId: "e", eventTime: start,
  data: { startTime: start, endTime: start, maxSpeedOverKph: over, speedLimitPostedKph: 96.56, vehicle: { id: "s-" + truck, name: truck } } });
const alert = (truck = "10002") => ({ eventType: "AlertIncident", eventTime: "2026-12-29T17:58:00Z", data: { configurationId: "cfg-1", happenedAtTime: "2026-12-29T17:58:00Z",
  incidentUrl: "https://cloud.samsara.com/x", conditions: [{ description: "A safety event occurred", details: { safetyEvent: { vehicle: { id: "s-" + truck, name: truck } } } }] } });
const P = ["Alex, slow down.", "Second part.", 'Reply "OK" once parked.'];
const DISPATCHER = "+15550100009";
const toDriver = () => texts.filter((t) => t.to !== DISPATCHER);
const toDispatcher = () => texts.filter((t) => t.to === DISPATCHER);
const approve = (kind) => act("save_template", { kind, parts: ["{name}, hi{place}."], approve: true });

beforeEach(async () => { reset(); key = (await act("new_key")).key; });

test("webhook: refused without the right key, and before any key exists", async () => {
  assert.equal((await sam(speeding(), null)).status, 401);
  assert.equal((await sam(speeding(), "wrong")).status, 401);
  assert.equal(db.samsara_inbox.length, 0);
  db.samsara_config[0].key_hash = null;
  assert.equal((await sam(speeding(), key)).status, 401);
  assert.equal((await sam(speeding(), "")).status, 401);
});
test("webhook: only the hash of the key is stored; a new key kills the old one", async () => {
  assert.equal(JSON.stringify(db.samsara_config).includes(key), false);
  const old = key; key = (await act("new_key")).key;
  assert.equal((await sam(speeding(), old)).status, 401);
  assert.equal((await sam(speeding())).stored, true);
});
test("webhook: truck finds the driver; repeats and small speeding are not stored; nobody is texted", async () => {
  assert.equal((await sam(speeding())).stored, true);
  await sam(speeding());
  assert.equal((await sam(speeding("10001", 16))).stored, false);
  assert.equal((await sam({ eventType: "Ping", event: {} })).status, 200);
  assert.equal((await sam("not json")).status, 400);
  assert.equal(db.samsara_inbox.length, 1);
  const r = db.samsara_inbox[0];
  assert.deepEqual([r.driver_id, r.vehicle_id, r.speed_mph, r.over_mph, r.status], ["d1", "v1", 75, 15, "new"]);
  assert.equal((await sam(speeding("99999"))).stored, false);   // not a FleetGuard truck
  assert.equal((await act("status")).unknownTruck, "99999");
  await sam(speeding("90001"));
  assert.deepEqual(db.samsara_inbox.slice(1).map((x) => [x.vehicle_id, x.driver_id]), [["v3", null]]);
  const odd = alert(); odd.data.conditions = []; await sam(odd);   // no truck in the message: kept, so it can be read
  assert.equal(db.samsara_inbox[2].truck_number, null);
  assert.equal(texts.length, 0); assert.equal(db.safety_events.length, 0);
});

test("inbox: admins only", async () => {
  for (const who of [null, "nobody", "disp", "banned"]) assert.ok([401, 403].includes((await act("status", {}, who)).status), String(who));
});
test("send: refused until the wording is approved", async () => {
  await sam(speeding()); const id = db.samsara_inbox[0].id;
  assert.match((await act("send", { id, parts: P })).error, /Approve the wording/);
  await approve("speeding");
  await act("save_template", { kind: "speeding", parts: ["{name}, changed."], approve: false });
  assert.match((await act("send", { id, parts: P })).error, /Approve the wording/);
  await settle(); assert.equal(texts.length, 0); assert.equal(db.safety_events.length, 0);
});
test("send: text, safety log, SMS log", async () => {
  await approve("speeding"); await sam(speeding()); const id = db.samsara_inbox[0].id;
  assert.equal((await act("send", { id, parts: P })).ok, true);
  assert.equal(db.sms_notifications.length, 1, "logged before the parts go out, so an OK matches it");
  await settle();
  assert.deepEqual(toDriver().map((t) => [t.to, t.body]), P.map((p) => ["+15550100001", p]));
  const n = db.sms_notifications[0], e = db.safety_events[0];
  assert.deepEqual([n.reminder_type, n.status, n.message_body, n.driver_id], ["safety_alert", "sent", P.join("\n"), "d1"]);
  assert.deepEqual([e.event_type, e.severity, e.event_date, e.action_taken, e.status, e.created_by], ["Speeding", "critical", "2026-12-29", "coached", "open", "admin"]);
  assert.match(e.description, /75 mph in a 60 mph zone \(\+15\)\nText sent to driver \(3 parts\)/);
  assert.equal(db.samsara_inbox[0].status, "sent");
});
test("dispatcher: one short text, after the driver's last part", async () => {
  await approve("speeding"); await sam(speeding());
  await act("send", { id: db.samsara_inbox[0].id, parts: P, place: "I-40, Amarillo TX" }); await settle();
  assert.deepEqual(texts.at(-1), { to: DISPATCHER, body: "ALEX TEST DRIVER #10001 - Speeding 75 in a 60, Dec 29 8:54 AM CT, I-40, Amarillo TX" });
  assert.match(db.safety_events[0].description, /Text sent to driver \(3 parts\)\.\nDispatcher Dana texted\.$/);
});
test("dispatcher: nothing until the driver has it all, nor on log only or skip", async () => {
  await approve("speeding"); await sam(speeding()); await sam(speeding("10001", 30, "2026-12-29T16:00:00Z")); await sam(speeding("10001", 30, "2026-12-29T17:00:00Z"));
  bot.fail = (n) => n === 2;
  await act("send", { id: db.samsara_inbox[0].id, parts: P }); await settle(); bot.fail = null;
  await act("log_only", { id: db.samsara_inbox[1].id }); await act("skip", { id: db.samsara_inbox[2].id }); await settle();
  assert.equal(toDispatcher().length, 0);
});
test("dispatcher: a problem there is written down and never spoils the driver's text", async () => {
  await approve("speeding"); await sam(speeding("10002")); await sam(speeding());
  await act("send", { id: db.samsara_inbox[0].id, parts: P }); await settle();
  assert.match(db.safety_events[0].description, /Dispatcher Nobody not texted: no phone number\./);
  bot.fail = (n) => n === 7;      // 3 parts, 3 parts, then the dispatcher
  await act("send", { id: db.samsara_inbox[1].id, parts: P }); await settle();
  assert.match(db.safety_events[1].description, /Dispatcher Dana not texted: the SMS bot refused/);
  assert.deepEqual(db.samsara_inbox.map((x) => [x.status, x.last_error]), [["sent", null], ["sent", null]]);
  assert.equal(db.safety_events[1].action_taken, "coached");
});
test("send: two clicks at once send one text", async () => {
  await approve("speeding"); await sam(speeding()); const id = db.samsara_inbox[0].id;
  const r = await Promise.all([act("send", { id, parts: P }), act("send", { id, parts: P })]);
  await settle();
  assert.deepEqual(r.map((x) => !!x.ok).sort(), [false, true]);
  assert.equal(toDriver().length, 3); assert.equal(toDispatcher().length, 1); assert.equal(db.safety_events.length, 1);
  assert.equal((await act("send", { id, parts: P })).status, 409);
});
test("send: bot stops half way; the retry sends only the rest, one log entry", async () => {
  await approve("speeding"); await sam(speeding()); const id = db.samsara_inbox[0].id;
  bot.fail = (n) => n === 2;
  await act("send", { id, parts: P }); await settle();
  assert.equal(texts.length, 1);
  assert.deepEqual([db.samsara_inbox[0].status, db.samsara_inbox[0].parts_sent], ["failed", 1]);
  assert.equal(db.safety_events[0].action_taken, "none");
  bot.fail = null;
  await act("send", { id, parts: ["changed", "Second better.", P[2]] }); await settle();
  assert.deepEqual(toDriver().map((t) => t.body), [P[0], "Second better.", P[2]]);
  assert.equal(toDispatcher().length, 1);
  assert.equal(db.safety_events.length, 1); assert.equal(db.sms_notifications.length, 1);
  assert.equal(db.safety_events[0].action_taken, "coached");
  assert.equal(db.sms_notifications[0].message_body, [P[0], "Second better.", P[2]].join("\n"));
});
test("send: one that died half way opens again after 10 minutes, not before", async () => {
  await approve("speeding"); await sam(speeding()); const r = db.samsara_inbox[0];
  const died = (min) => Object.assign(r, { status: "sending", parts_sent: 1, message_parts: [...P], handled_at: new Date(Date.now() - min * 60_000).toISOString() });
  died(9); assert.equal((await act("send", { id: r.id, parts: P })).status, 409); assert.equal((await act("log_only", { id: r.id })).ok, false);
  died(11); assert.equal((await act("send", { id: r.id, parts: P })).sending, 2); await settle();
  assert.deepEqual(toDriver().map((t) => t.body), P.slice(1));
});
test("send: no answer from the bot is reported, not repeated", async () => {
  await approve("speeding"); await sam(speeding()); bot.fail = "timeout";
  await act("send", { id: db.samsara_inbox[0].id, parts: P }); await settle();
  assert.match(db.samsara_inbox[0].last_error, /Check Google Voice/);
  assert.equal(db.sms_notifications[0].status, "failed");
});
test("send: no driver, vacation, SMS hold, blanks", async () => {
  await approve("speeding");
  await sam(speeding("90001")); await sam(speeding("90002")); await sam(speeding());
  const [a, b, c] = db.samsara_inbox;
  assert.match((await act("send", { id: a.id, parts: P })).error, /No driver/);
  assert.match((await act("send", { id: b.id, parts: P })).error, /vacation/);
  assert.match((await act("send", { id: c.id, parts: ["Hi {name}"] })).error, /blank/);
  db.driver_phones[0].sms_hold = true;
  assert.match((await act("send", { id: c.id, parts: P })).error, /hold/);
  await settle(); assert.equal(texts.length, 0);
});
test("alert of unknown kind: picked once, remembered next time", async () => {
  await sam(alert()); const r = db.samsara_inbox[0];
  assert.equal(r.kind, "other");
  assert.match((await act("send", { id: r.id, parts: P })).error, /Pick what happened/);
  assert.equal((await act("log_only", { id: r.id })).ok, false);
  assert.equal((await act("set_kind", { id: r.id, kind: "speeding" })).ok, false);
  assert.equal((await act("set_kind", { id: r.id, kind: "rolling_stop" })).ok, true);
  const next = alert(); next.data.happenedAtTime = "2026-12-30T10:00:00Z"; await sam(next);
  assert.equal(db.samsara_inbox[1].kind, "rolling_stop");
});
test("log only: in the safety log, no text", async () => {
  await sam(speeding("10002")); const id = db.samsara_inbox[0].id;
  assert.equal((await act("log_only", { id })).ok, true); await settle();
  assert.deepEqual([db.safety_events.length, db.safety_events[0].action_taken, texts.length, db.sms_notifications.length], [1, "none", 0, 0]);
  assert.equal((await act("log_only", { id })).ok, false); assert.equal(db.safety_events.length, 1);
});
test("the typed place is kept in the safety log, but never replaces Samsara's", async () => {
  await approve("speeding"); await sam(speeding()); await sam(speeding("10002"));
  await act("send", { id: db.samsara_inbox[0].id, parts: P, place: " I-40,  Amarillo TX " }); await settle();
  await act("log_only", { id: db.samsara_inbox[1].id, place: "US-287" });
  assert.match(db.safety_events[0].description, /\nI-40, Amarillo TX\n/);
  assert.match(db.safety_events[1].description, /\nUS-287\n/);
  const a = alert(); a.data.address = "Main St"; await sam(a); await act("set_kind", { id: db.samsara_inbox[2].id, kind: "red_light" });
  await act("log_only", { id: db.samsara_inbox[2].id, place: "Other St" });
  assert.match(db.safety_events[2].description, /Main St/);
});
test("skip and put back: no log entry", async () => {
  await sam(speeding()); const id = db.samsara_inbox[0].id;
  assert.equal((await act("skip", { id })).ok, true); assert.equal((await act("skip", { id })).ok, false);
  assert.equal((await act("restore", { id })).ok, true);
  assert.equal(db.samsara_inbox[0].status, "new"); assert.equal(db.safety_events.length, 0);
});
test("speeding from 10 over: kept, 10 to 14 is major, 15 and up is critical", async () => {
  db.samsara_config[0].min_over_mph = 10;
  assert.equal((await sam(speeding("10001", 14.5))).stored, false);                              // 9 over
  await sam(speeding("10001", 16.1)); await sam(speeding("10001", 24.14, "2026-12-29T16:00:00Z")); // 10 and 15 over
  for (const r of [...db.samsara_inbox]) await act("log_only", { id: r.id });
  assert.deepEqual(db.safety_events.map((e) => e.severity), ["major", "critical"]);
});

// ── samsara-poll: FleetGuard asks Samsara ──
const pollNow = (k = POLL_KEY) => post(poll, {}, k ? { "x-poll-key": k } : {});
// Every round starts from the same noon, with VGN's 10 mph limit.
const ask = (k) => { Object.assign(db.samsara_config[0], { min_over_mph: 10, polled_to: at(0) }); return pollNow(k); };
// Noon in Chicago today or yesterday, so "the same day" never depends on when the test runs.
const noon = (() => { const d = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10); return Date.parse(d + "T18:00:00Z"); })();
const at = (min) => new Date(noon + min * 60_000).toISOString();
let n = 0;
const place = (street) => ({ latitude: 1, longitude: 2, address: { streetNumber: "12", street, city: "Testville", neighborhood: "", state: "TX" } });
const event = (label, truck = "10001", o = {}) => ({ id: "ev-" + ++n, startMs: at(0), createdAtTime: at(2), updatedAtTime: at(2), eventState: "needsReview",
  asset: { id: "s-" + truck, name: truck }, behaviorLabels: [{ label, source: "SYSTEM" }], location: place("Main Street"), inboxEventUrl: "https://cloud.samsara.com/o/1/fleet/safety/x", ...o });
// over: [minute, km/h, limit km/h, street]
const trip = (truck, start, ...over) => ({ asset: { id: "9" + truck, name: truck }, tripStartTime: at(start), updatedAtTime: at(start + 60),
  intervals: over.map(([m, max, lim, street = "I 40;US 93", o = {}]) => ({ startTime: at(m), endTime: at(m + 1), isDismissed: false, severityLevel: "light", maxSpeedKilometersPerHour: max, postedSpeedLimitKilometersPerHour: lim, location: place(street), ...o })) });
const boxes = () => db.samsara_inbox.map((x) => [x.truck_number, x.speed_mph, x.limit_mph, x.over_mph, x.times, x.status]);

test("poll: refused without the right key", async () => {
  for (const k of [null, "wrong"]) assert.equal((await pollNow(k)).status, 401);
  db.samsara_config[0].poll_key_hash = null; assert.equal((await pollNow()).status, 401);
  assert.equal(samsara.asked.length, 0);
});
test("poll: stops land in the box with driver, place and link; nobody is texted", async () => {
  samsara.pages = [[event("RollingStop")], [event("RanRedLight", "10002"), event("LightSpeeding")]];
  assert.equal((await ask()).added, 2);
  assert.deepEqual(db.samsara_inbox.map((x) => [x.kind, x.driver_id, x.place, x.incident_url]), [
    ["rolling_stop", "d1", "Main Street, Testville, TX", "https://cloud.samsara.com/o/1/fleet/safety/x"], ["red_light", "d2", "Main Street, Testville, TX", "https://cloud.samsara.com/o/1/fleet/safety/x"]]);
  for (const a of samsara.asked) { assert.equal(a.auth, "Bearer tok"); assert.equal(a.url.search.includes("tok"), false); }
  assert.equal(texts.length, 0); assert.equal(db.safety_events.length, 0);
});
test("poll: speeding is judged by mph, not by Samsara's label; the worst of the trip is shown", async () => {
  samsara.trips = [trip("10001", 0, [5, 121, 105], [10, 120.99, 96.56], [20, 100.006, 72.42, "Main Street"], [30, 119, 96.56]),   // 10, 15, 17, 14 over
    trip("10002", 0, [5, 119, 105]), trip("90001", 0), trip("90002", 0, [5, 130, 96.56, "I 40", { isDismissed: true }])];                 // 9 over, none, dismissed
  await ask();
  assert.deepEqual(boxes(), [["10001", 62, 45, 17, 4, "new"]]);
  const r = db.samsara_inbox[0];
  assert.deepEqual([r.driver_id, r.place, r.occurred_at], ["d1", "Main Street, Testville, TX", at(20)]);
  assert.equal(r.incident_url, "https://cloud.samsara.com/o/1/fleet/reports/safety/speeding/devices/910001/trip/" + Date.parse(at(20)));
});
test("poll: speeds are the same as on Samsara's page", async () => {
  // km/h and limit from the API, then what Samsara's Trip Speeding Summary showed for them.
  for (const [max, lim, speed, limit] of [[97.99, 72, 60, 45], [106.99, 89, 66, 55], [115.99, 89, 72, 55], [110.99, 89, 68, 55], [112, 89, 69, 55], [74.99, 48, 46, 30], [119.987, 97, 74, 60], [105.98, 89, 65, 55], [112.65408, 96.56064, 70, 60]]) {
    db.samsara_inbox = []; samsara.trips = [trip("10001", 0, [5, max, lim])]; await ask();
    assert.deepEqual(boxes(), [["10001", speed, limit, speed - limit, 1, "new"]]);
  }
});
test("poll: later trips of the day join the waiting alert, once each", async () => {
  const a = trip("10001", 0, [5, 121, 96.56]), b = trip("10001", 90, [95, 129, 96.56], [99, 113, 96.56]), c = trip("10001", 200, [205, 113, 96.56]);
  samsara.trips = [a]; await ask(); await ask();
  assert.deepEqual(boxes(), [["10001", 75, 60, 15, 1, "new"]]);
  samsara.trips = [a, b, c]; assert.deepEqual([(await ask()).joined, (await ask()).joined], [2, 0]);
  assert.deepEqual(boxes(), [["10001", 80, 60, 20, 4, "new"]]);
  assert.equal(db.samsara_inbox[0].occurred_at, at(95));
  await act("log_only", { id: db.samsara_inbox[0].id });
  assert.match(db.safety_events[0].description, /80 mph in a 60 mph zone \(\+20\)\nSpeeding 4 times that day/);
});
test("poll: another truck, another day, or an alert already handled starts a new one", async () => {
  const a = trip("10001", 0, [5, 121, 96.56]);
  samsara.trips = [a, trip("10002", 0, [5, 121, 96.56]), trip("10001", -24 * 60 + 30, [-24 * 60 + 35, 121, 96.56])];
  await ask();
  assert.equal(db.samsara_inbox.length, 3);
  await act("skip", { id: db.samsara_inbox[0].id });
  samsara.trips = [a, trip("10001", 90, [95, 113, 96.56])]; await ask(); await ask();
  assert.deepEqual(boxes().at(-1), ["10001", 70, 60, 10, 1, "new"]);
  assert.equal(db.samsara_inbox.length, 4);
});
test("send: refused when a worse speeding joined after the page was opened", async () => {
  await approve("speeding"); samsara.trips = [trip("10001", 0, [5, 121, 96.56])]; await ask();
  const { id, occurred_at: seen } = db.samsara_inbox[0];
  samsara.trips.push(trip("10001", 90, [95, 135, 96.56])); await ask();
  assert.match((await act("send", { id, parts: P, seen })).error, /worse one/); await settle(); assert.equal(texts.length, 0);
  assert.equal((await act("send", { id, parts: P, seen: at(95) })).ok, true); await settle();
  assert.match(toDispatcher()[0].body, /Speeding 83 in a 60/);
});
test("poll: the same stop twice is one alert, also after it was skipped", async () => {
  samsara.pages = [[event("RollingStop")]];
  await ask(); assert.equal((await ask()).added, 0);
  await act("skip", { id: db.samsara_inbox[0].id }); await ask();
  assert.deepEqual(db.samsara_inbox.map((x) => x.status), ["skipped"]);
});
test("poll: dismissed, old and foreign events are left out; a truck without a driver is kept", async () => {
  samsara.pages = [[event("RollingStop", "10001", { eventState: "dismissed" }), event("RollingStop", "10001", { startMs: at(-60 * 30) }), event("RollingStop", "99999"), event("RollingStop", "90001")]];
  assert.equal((await ask()).added, 1);
  assert.deepEqual([db.samsara_inbox[0].vehicle_id, db.samsara_inbox[0].driver_id], ["v3", null]);
  assert.equal((await act("status")).unknownTruck, "99999");
});
test("poll: a failed round is reported and repeated from the same point", async () => {
  await pollNow(); const to = db.samsara_config[0].polled_to; assert.ok(to);
  for (const [status, words] of [[401, /did not accept/], [403, /needs the permission Read/], [500, /HTTP 500/], ["timeout", /did not answer/]]) {
    samsara.status = status; const r = await pollNow();
    assert.equal(r.ok, false); assert.match((await act("status")).pollError, words); assert.equal(db.samsara_config[0].polled_to, to);
  }
  samsara.status = 200; samsara.token = ""; assert.match((await pollNow()).error, /not saved yet/);
  samsara.token = "tok"; samsara.asked = []; await pollNow(); assert.equal((await act("status")).pollError, null);
  const back = (p) => (Date.parse(to) - Date.parse(samsara.asked.find((a) => a.url.pathname === p).url.searchParams.get("startTime"))) / 3600_000;
  assert.deepEqual([back("/safety-events/stream"), back("/speeding-intervals/stream")], [1, 12]);
});
test("poll: when one list is refused the other is still saved, and the problem is named", async () => {
  samsara.pages = [[event("RollingStop")]]; samsara.deny = "speeding-intervals";
  assert.equal((await ask()).ok, false);
  assert.equal(db.samsara_inbox.length, 1); assert.equal(db.samsara_config[0].polled_to, at(0));
  assert.match((await act("status")).pollError, /Read Speeding Intervals/);
});
test("poll: more than 50 trucks are asked in groups", async () => {
  samsara.trucks = Array.from({ length: 120 }, (_, i) => ({ id: "t" + i })); await ask();
  assert.deepEqual(samsara.asked.filter((a) => a.url.pathname.startsWith("/speeding")).map((a) => a.url.searchParams.get("assetIds").split(",").length), [50, 50, 20]);
});
test("poll: a stop from the feed can be sent like any other", async () => {
  samsara.pages = [[event("RollingStop")]]; await ask(); await approve("rolling_stop");
  await act("send", { id: db.samsara_inbox[0].id, parts: P }); await settle();
  assert.equal(toDriver().length, 3); assert.match(toDispatcher()[0].body, /Rolling stop, .*, Main Street, Testville, TX$/);
  assert.equal(db.safety_events[0].clip_url, "https://cloud.samsara.com/o/1/fleet/safety/x");
});

// ── truck miles ──
const odo = (truck, miles, time, type = "obdOdometerMeters") => ({ id: "s-" + truck, name: truck, [type]: { time, value: Math.ceil(miles * 1609.344) } });
const milesNow = () => db.truck_miles.map((r) => [r.vehicle_id, r.day, r.miles]);
const nextHour = () => { db.samsara_config[0].miles_read_at = new Date(Date.now() - 3600_000).toISOString(); };
test("miles: one line per truck and Chicago day, the last reading stays", async () => {
  samsara.stats = [odo("10001", 324182, "2026-12-29T23:00:00Z"), odo("10002", 86168, "2026-12-30T03:00:00Z"), odo("99999", 5, "2026-12-29T23:00:00Z")];
  assert.equal((await ask()).miles, 2);
  assert.deepEqual(milesNow(), [["v1", "2026-12-29", 324182], ["v2", "2026-12-29", 86168]]);
  nextHour(); samsara.stats = [odo("10001", 324240, "2026-12-30T00:10:00Z"), odo("10002", 86300, "2026-12-30T07:00:00Z")]; await ask();
  assert.deepEqual(milesNow(), [["v1", "2026-12-29", 324240], ["v2", "2026-12-29", 86168], ["v2", "2026-12-30", 86300]]);
});
test("miles: the real reading of a truck comes out as on its dash", async () => {
  samsara.stats = [{ id: "s", name: "10001", obdOdometerMeters: { time: "2026-12-29T22:00:00Z", value: 521720060 } }]; await ask();
  assert.equal(db.truck_miles[0].miles, 324181);
});
test("miles: no reading, zero, GPS only or nonsense is left out", async () => {
  const t = "2026-12-29T23:00:00Z";
  samsara.stats = [{ id: "a", name: "10001" }, odo("10002", 0, t), odo("90001", 5000, t, "gpsOdometerMeters"), odo("90002", 99_999_999, t), { id: "b", name: "10001", obdOdometerMeters: { value: 5e7 } }];
  assert.equal((await ask()).miles, 0); assert.equal(db.truck_miles.length, 0);
});
test("miles: read once an hour, not every 5 minutes", async () => {
  const asked = () => samsara.asked.filter((a) => a.url.pathname === "/fleet/vehicles/stats").length;
  await ask(); await ask(); assert.equal(asked(), 1);
  nextHour(); await ask(); assert.equal(asked(), 2);
});
test("miles: a problem is named, tried again next round, and never stops the alerts", async () => {
  samsara.deny = "/vehicles/stats"; samsara.pages = [[event("RollingStop")]];
  const r = await ask(); assert.deepEqual([r.ok, r.added, r.miles], [true, 1, null]);
  let s = await act("status"); assert.equal(s.pollError, null); assert.match(s.milesError, /Read Vehicle Statistics/); assert.equal(s.milesAt, null);
  samsara.deny = null; samsara.stats = [odo("10001", 100, at(0))]; assert.equal((await ask()).miles, 1);
  s = await act("status"); assert.equal(s.milesError, null); assert.ok(s.milesAt);
});
test("miles: still saved when an alert list fails", async () => {
  samsara.deny = "speeding-intervals"; samsara.stats = [odo("10001", 100, at(0))];
  assert.equal((await ask()).ok, false); assert.equal(db.truck_miles.length, 1);
});

// ── automatic texts ──
afterEach(() => mock.timers.reset());
// The clock, in minutes from the same noon in Chicago as the trips.
const clock = (min) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: noon + min * 60_000 }); };
const WORDS = { speeding: ["{name}, {speed} mph in a {limit} mph zone{place} on {when}.", "Slow down."], rolling_stop: ["{name}, stop sign{place} on {when}."], red_light: ["{name}, red light{place} on {when}."] };
const auto = async (...kinds) => { for (const kind of kinds) { await act("save_template", { kind, parts: WORDS[kind], approve: true }); assert.equal((await act("set_auto", { kind, on: true })).ok, true); } };
const round = async (min) => { clock(min); const r = await ask(); await settle(); return r.texting; };
const over = (truck, start, max = 121) => trip(truck, start, [start + 5, max, 96.56]);
const states = () => db.samsara_inbox.map((x) => x.status);

test("auto: off until an admin turns it on, and only on approved wording", async () => {
  samsara.trips = [over("10001", 0)]; await approve("speeding");
  assert.equal(await round(20), 0); assert.deepEqual([texts.length, ...states()], [0, "new"]);
  for (const who of [null, "disp", "banned"]) assert.ok([401, 403].includes((await act("set_auto", { kind: "speeding", on: true }, who)).status));
  assert.match((await act("set_auto", { kind: "red_light", on: true })).error, /Approve the wording/);
  assert.match((await act("set_auto", { kind: "other", on: true })).error, /Unknown/);
  assert.deepEqual((await act("status")).autoOn, {});
});
test("auto: the driver gets the approved text, the dispatcher the short one, and it is in the log", async () => {
  clock(0); await auto("speeding"); samsara.trips = [over("10001", 0)];
  assert.equal(await round(20), 1);
  const when = "at 12:05 PM CT", day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" }).format(noon);
  assert.deepEqual(texts, [{ to: "+15550100001", body: "Alex, 75 mph in a 60 mph zone at I 40, Testville, TX on " + day + " " + when + "." }, { to: "+15550100001", body: "Slow down." },
    { to: DISPATCHER, body: "ALEX TEST DRIVER #10001 - Speeding 75 in a 60, " + day + " 12:05 PM CT, I 40, Testville, TX" }]);
  const r = db.samsara_inbox[0], e = db.safety_events[0];
  assert.deepEqual([r.status, r.auto, r.handled_by, r.handled_by_email], ["sent", true, "admin", "automatic"]);
  assert.deepEqual([e.action_taken, e.created_by, e.status], ["coached", "admin", "open"]); assert.match(e.description, /Text sent to driver automatically \(2 parts\)\.\nDispatcher Dana texted\.$/);
  assert.equal(db.sms_notifications[0].reminder_type, "safety_alert");
  assert.equal(await round(25), 0); assert.equal(texts.length, 3);
});
test("auto: only the kind that is on, and never what was already waiting", async () => {
  samsara.trips = [over("10001", 0)]; samsara.pages = [[event("RollingStop", "10002")]]; await round(20);
  clock(30); await auto("speeding"); await round(35);
  assert.deepEqual([texts.length, ...states()], [0, "new", "new"]);
  samsara.trips.push(over("10002", 40)); await round(60);
  assert.deepEqual(toDriver().map((t) => t.to), ["+15550100002", "+15550100002"]);
  assert.deepEqual(states(), ["new", "new", "sent"]);
});
test("auto: nothing at night; the morning round sends it", async () => {
  clock(0); await auto("speeding"); samsara.trips = [over("10001", 14 * 60)];              // 2 AM
  for (const h of [14.5, 18, 20.9]) assert.equal(await round(h * 60), 0);
  assert.equal(await round(21 * 60), 1);                                                    // 9:00 AM
  assert.deepEqual([9, 20, 21].map((h) => pickAuto(new Date(noon + (h - 12) * 3600_000), { speeding: { since: at(-999) } },
    [{ id: "a", kind: "speeding", driver_id: "d", vehicle_id: "v", occurred_at: at(-200), received_at: at(-190) }], [], [{ id: "v", assigned_driver_id: "d" }]).send.length), [1, 1, 0]);
});
test("auto: one speeding text per driver per day, the rest waits; a new day starts over", async () => {
  clock(-150); await auto("speeding"); samsara.trips = [over("10001", -160)]; assert.equal(await round(-140), 1);
  samsara.trips.push(over("10001", 0, 135)); assert.equal(await round(20), 0);
  assert.deepEqual(states(), ["sent", "new"]);
  samsara.trips.push(over("10001", 22 * 60)); assert.equal(await round(22 * 60 + 20), 1);
  assert.deepEqual(states(), ["sent", "new", "sent"]);
});
test("auto: at most two texts per driver in 24 hours, pressed ones count", async () => {
  clock(0); await auto("rolling_stop"); samsara.pages = [[event("RollingStop"), event("RollingStop"), event("RollingStop")]];
  assert.deepEqual([await round(5), await round(10), await round(15), await round(20)], [1, 1, 0, 0]);
  assert.deepEqual(states(), ["sent", "sent", "new"]);
});
test("auto: no phone, SMS hold, vacation, no driver, another driver by now or in the shop: it waits", async () => {
  clock(0); await auto("rolling_stop", "speeding");
  samsara.pages = [[event("RollingStop"), event("RollingStop", "10002"), event("RollingStop", "90001"), event("RollingStop", "90002")]];
  db.driver_phones[0].sms_hold = true; db.driver_phones.splice(1, 1); await round(5);
  assert.deepEqual([texts.length, db.safety_events.length, ...states()], [0, 0, "new", "new", "new", "new"]);
  db.driver_phones[0].sms_hold = false; db.vehicles[0].assigned_driver_id = "d2"; await round(10); assert.equal(texts.length, 0);
  db.vehicles[0].assigned_driver_id = "d1"; db.vehicles[0].shop_since = "2026-12-01"; await round(15); assert.equal(texts.length, 0);
  db.vehicles[0].shop_since = null; await round(20); assert.deepEqual(toDriver().map((t) => t.to), ["+15550100001"]);
});
test("auto: drivers who cannot be texted do not hold up the others", async () => {
  clock(0); await auto("rolling_stop");
  for (const i of [5, 6, 7]) { db.drivers.push({ id: "x" + i, name: "Off Duty", on_vacation: true }); db.driver_phones.push({ driver_id: "x" + i, phone_number: "+1555010001" + i, sms_hold: false }); db.vehicles.push({ id: "t" + i, truck_number: "2000" + i, assigned_driver_id: "x" + i }); }
  samsara.pages = [[...[5, 6, 7].map((i) => event("RollingStop", "2000" + i)), event("RollingStop", "10002", { startMs: at(3) })]];
  assert.equal(await round(5), 1); assert.deepEqual(toDriver().map((t) => t.to), ["+15550100002"]);
});
test("auto: when the bot fails, the next driver is not tried, it pauses, then goes on", async () => {
  clock(0); await auto("rolling_stop"); samsara.pages = [[event("RollingStop"), event("RollingStop", "10002")]]; bot.fail = "http";
  await round(5); assert.deepEqual(states(), ["failed", "new"]);
  bot.fail = null; assert.equal(await round(10), 0); assert.match((await act("status")).autoNote, /did not go out/); assert.equal(texts.length, 0);
  assert.equal(await round(40), 1); assert.deepEqual(states(), ["failed", "sent"]); assert.equal((await act("status")).autoNote, null);
});
test("auto: turned off means off, also in the middle of a round", async () => {
  clock(0); await auto("rolling_stop"); samsara.pages = [[event("RollingStop"), event("RollingStop", "10002")]];
  clock(5); bot.delay = 20; await ask(); await act("set_auto", { kind: "rolling_stop", on: false }); await settle(); bot.delay = 0;
  assert.ok(toDriver().length <= 1); assert.equal(states()[1], "new"); assert.deepEqual((await act("status")).autoOn, {});
  const n = texts.length; await round(10); assert.equal(texts.length, n);
});
test("auto: a press at the same moment does not double the text", async () => {
  clock(0); await auto("rolling_stop"); samsara.pages = [[event("RollingStop")]]; db.samsara_config[0].auto_on = {}; await round(5);
  db.samsara_config[0].auto_on = { rolling_stop: { since: at(0), by: "admin" } }; clock(10);
  await Promise.all([ask(), act("send", { id: db.samsara_inbox[0].id, parts: ["Alex, stop."] })]); await settle();
  assert.equal(toDriver().length, 1); assert.equal(db.safety_events.length, 1); assert.equal(db.sms_notifications.length, 1);
});
test("auto: the limits per round and per day", () => {
  const now = new Date(noon), on = { rolling_stop: { since: at(-600) } };
  const w = Array.from({ length: 10 }, (_, i) => ({ id: "w" + i, kind: "rolling_stop", driver_id: "d" + i, vehicle_id: "v" + i, occurred_at: at(-60), received_at: at(-50) }));
  const trucks = w.map((x) => ({ id: x.vehicle_id, assigned_driver_id: x.driver_id }));
  const sent = (n) => Array.from({ length: n }, (_, i) => ({ id: "s" + i, kind: "rolling_stop", driver_id: "x" + i, occurred_at: at(-300), handled_at: at(-200), status: "sent", auto: true, parts_sent: 1 }));
  assert.deepEqual([pickAuto(now, on, w, [], trucks).send.length, pickAuto(now, on, w, sent(AUTO.PER_DAY - 1), trucks).send.length], [AUTO.PER_ROUND, 1]);
  const full = pickAuto(now, on, w, sent(AUTO.PER_DAY), trucks); assert.equal(full.send.length, 0); assert.match(full.note, /30 automatic texts/);
  assert.equal(pickAuto(now, on, [{ ...w[0], occurred_at: at(-17 * 60) }], [], trucks).send.length, 0);
});
test("auto: the text is filled in exactly as on the page", () => {
  const page = fs.readFileSync(new URL("../../../js/samsara.js", import.meta.url), "utf8").replace("return {load,", "return {filled:(t,r)=>{templates={[r.kind]:t};return fill(r,fitPlace(r));},load,");
  const { filled } = new Function(page + ";return SAMSARA")();
  const r = { kind: "speeding", driver_name: "ALEX TEST DRIVER", occurred_at: "2026-12-29T22:05:48Z", speed_mph: 76, limit_mph: 65, over_mph: 11, place: "I 85, Charlotte, NC" };
  const long = "Martin Luther King Junior Memorial Expressway North, Rancho Cucamonga, CA";
  for (const parts of [...Object.values(WORDS), db.safety_text_templates[0].parts, ["{name} {speed} {limit} {over}{place} {what}"]])
    for (const x of [r, { ...r, driver_name: "Zo\u00eb O\u2019Neil" }, { ...r, place: null }, { ...r, place: long }, { ...r, place: long + " " + "x".repeat(150) }, { ...r, speed_mph: null }, { ...r, driver_name: null, occurred_at: "2026-07-01T04:59:00Z" }])
      assert.deepEqual(fillParts(parts, x), filled({ parts }, x));
  assert.equal(fillParts(db.safety_text_templates[0].parts, r)[0], "Alex, we received a high-severity Samsara speeding alert: 76 mph in a 65 mph zone at I 85, Charlotte, NC on Dec 29 at 4:05 PM CT.");
});
