// node --test supabase/tests/samsara/      (real function code, fake database and SMS bot)
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, texts, bot, reset, settle, webhook, inbox, poll, samsara, POLL_KEY } from "./fake-backend.mjs";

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
const ask = (k = POLL_KEY) => post(poll, {}, k ? { "x-poll-key": k } : {});
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
let n = 0;
const event = (label, truck = "10001", o = {}) => ({ id: "ev-" + ++n, startMs: ago(10), createdAtTime: ago(8), updatedAtTime: ago(8), eventState: "needsReview",
  asset: { id: "s-" + truck, name: truck, type: "vehicle" }, behaviorLabels: [{ label, source: "automated" }],
  location: { latitude: 1, longitude: 2, headingDegrees: 0, address: { streetNumber: "12", street: "Main Street", city: "Testville", state: "TX" } },
  inboxEventUrl: "https://cloud.samsara.com/o/1/fleet/safety/x", ...o });
const speed = (max, limit) => ({ speedingMetadata: { maxSpeedKilometersPerHour: max, postedSpeedLimitKilometersPerHour: limit } });

test("poll: refused without the right key", async () => {
  for (const k of [null, "wrong"]) assert.equal((await ask(k)).status, 401);
  db.samsara_config[0].poll_key_hash = null; assert.equal((await ask()).status, 401);
  assert.equal(samsara.asked.length, 0);
});
test("poll: violations land in the box with driver, place and speed; nobody is texted", async () => {
  db.samsara_config[0].min_over_mph = 10;
  samsara.pages = [[event("RollingStop"), event("SevereSpeeding", "10002", speed(121, 97))], [event("RanRedLight"), event("ModerateSpeeding", "10001", speed(116, 105))]];
  const r = await ask();
  assert.deepEqual([r.ok, r.events, r.added], [true, 4, 3]);                                   // 72 in a 65 is not kept
  assert.deepEqual(db.samsara_inbox.map((x) => [x.kind, x.driver_id, x.speed_mph, x.limit_mph, x.over_mph, x.place]), [
    ["rolling_stop", "d1", null, null, null, "Main Street, Testville, TX"], ["speeding", "d2", 75, 60, 15, "Main Street, Testville, TX"], ["red_light", "d1", null, null, null, "Main Street, Testville, TX"]]);
  assert.equal(samsara.asked[0].auth, "Bearer tok"); assert.equal(samsara.asked[0].url.search.includes("tok"), false);
  assert.equal(texts.length, 0); assert.equal(db.safety_events.length, 0);
});
test("poll: the same event twice is one alert, also after it was skipped", async () => {
  samsara.pages = [[event("RollingStop")]];
  await ask(); assert.equal((await ask()).added, 0);
  await act("skip", { id: db.samsara_inbox[0].id }); await ask();
  assert.deepEqual(db.samsara_inbox.map((x) => x.status), ["skipped"]);
});
test("poll: a higher top speed updates a waiting alert, never a handled one", async () => {
  const e = event("HeavySpeeding", "10001", speed(121, 97)); samsara.pages = [[e]]; await ask();
  Object.assign(e, speed(129, 97)); await ask(); assert.equal(db.samsara_inbox[0].over_mph, 20);
  await act("log_only", { id: db.samsara_inbox[0].id });
  Object.assign(e, speed(140, 97)); await ask();
  assert.equal(db.samsara_inbox[0].over_mph, 20); assert.equal(db.samsara_inbox.length, 1);
});
test("poll: dismissed, old and foreign events are left out; a truck without a driver is kept", async () => {
  samsara.pages = [[event("RollingStop", "10001", { eventState: "dismissed" }), event("RollingStop", "10001", { startMs: ago(60 * 30) }), event("RollingStop", "99999"), event("RollingStop", "90001"), event("SevereSpeeding")]];
  const r = await ask();
  assert.deepEqual([r.added, r.noSpeed], [1, 1]);
  assert.deepEqual([db.samsara_inbox[0].vehicle_id, db.samsara_inbox[0].driver_id], ["v3", null]);
  assert.equal((await act("status")).unknownTruck, "99999");
});
test("poll: a failed round is reported and repeated from the same point", async () => {
  await ask(); const to = db.samsara_config[0].polled_to; assert.ok(to);
  for (const [status, words] of [[401, /did not accept/], [403, /Read Safety Events/], [500, /HTTP 500/], ["timeout", /did not answer/]]) {
    samsara.status = status; const r = await ask();
    assert.equal(r.ok, false); assert.match((await act("status")).pollError, words); assert.equal(db.samsara_config[0].polled_to, to);
  }
  samsara.status = 200; samsara.token = ""; assert.match((await ask()).error, /not saved yet/);
  samsara.token = "tok"; await ask(); assert.equal((await act("status")).pollError, null);
  const u = samsara.asked.at(-1).url.searchParams;
  assert.equal(Date.parse(to) - Date.parse(u.get("startTime")), 60 * 60_000);                  // an hour of overlap
});
test("poll: an alert from the feed can be sent like any other", async () => {
  samsara.pages = [[event("RollingStop")]]; await ask(); await approve("rolling_stop");
  await act("send", { id: db.samsara_inbox[0].id, parts: P }); await settle();
  assert.equal(toDriver().length, 3); assert.match(toDispatcher()[0].body, /Rolling stop, .*, Main Street, Testville, TX$/);
  assert.equal(db.safety_events[0].clip_url, "https://cloud.samsara.com/o/1/fleet/safety/x");
});
