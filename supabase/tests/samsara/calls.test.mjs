// Drowsy, phone and seat belt alerts: a person calls, nothing is ever texted.
// node --test supabase/tests/samsara/calls.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { db, texts, reset, settle, inbox, poll, samsara, POLL_KEY } from "./fake-backend.mjs";
import { CALL_FROM, CALL_KINDS, CALL_LABELS, TEXT_KINDS, parseCallEvent, parseSafetyEvent } from "../../functions/_shared/samsara.ts";

const act = async (action, body = {}, who = "admin") => {
  const r = await inbox(new Request("http://x/", { method: "POST", headers: who ? { Authorization: "Bearer " + who } : {}, body: JSON.stringify({ action, ...body }) }));
  return { status: r.status, ...(await r.json()) };
};
const round = async () => { const r = await (await poll(new Request("http://x/", { method: "POST", headers: { "x-poll-key": POLL_KEY }, body: "{}" }))).json(); await settle(); return r; };
let n = 0;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const ev = (label, min = 30, truck = "10001", o = {}) => ({ id: "c-" + ++n, startMs: ago(min), createdAtTime: ago(min), updatedAtTime: ago(min), eventState: "needsReview", asset: { id: "s", name: truck },
  behaviorLabels: [{ label, source: "automated" }], location: { address: { street: "Main Street", city: "Testville", state: "TX" } }, inboxEventUrl: "https://cloud.samsara.com/o/1/e/" + n, media: [{ url: "https://secret.example/clip.mp4", input: "dashcamDriverFacing" }], ...o });
const box = () => db.samsara_inbox.map((x) => [x.truck_number, x.kind, x.times, x.driver_id, x.status]);
const cfg = () => db.samsara_config[0];
beforeEach(async () => { reset(); await act("set_calls", { on: true }); });

test("off until an admin switches it on; only admins can", async () => {
  reset(); samsara.callPages = [[ev("Drowsy")]];
  assert.equal((await round()).calls, null); assert.deepEqual(box(), []);
  assert.ok(!samsara.asked.some((a) => a.url.search.includes("Drowsy")), "Samsara is not even asked");
  for (const who of [null, "disp", "banned"]) assert.ok([401, 403].includes((await act("set_calls", { on: true }, who)).status));
  await act("set_calls", { on: true }); assert.equal((await act("status")).callsOn, true);
  assert.equal((await round()).calls, 1);
  await act("set_calls", { on: false }); samsara.callPages = [[ev("Drowsy")]]; assert.equal((await round()).calls, null); assert.equal(box().length, 1);
});
test("Samsara is asked with its own names, and the video links are not kept", async () => {
  samsara.callPages = [[ev("MobileUsage")]]; await round();
  const q = samsara.asked.find((a) => a.url.searchParams.get("behaviorLabels")?.includes("Drowsy"));
  assert.equal(q.url.searchParams.get("behaviorLabels"), "Drowsy,MobileUsage,NoSeatbelt"); assert.equal(q.url.searchParams.get("includeAsset"), "true");
  assert.ok(!JSON.stringify(db.samsara_inbox).includes("secret.example"));
});
test("one card per truck and kind, with every clip on it", async () => {
  samsara.callPages = [[ev("MobileUsage", 90), ev("Drowsy", 80)], [ev("MobileUsage", 10), ev("NoSeatbelt", 40, "10002")]];
  assert.equal((await round()).calls, 4);
  assert.deepEqual(box().sort(), [["10001", "drowsy", 1, "d1", "new"], ["10001", "phone", 2, "d1", "new"], ["10002", "seat_belt", 1, "d2", "new"]]);
  const phone = db.samsara_inbox.find((x) => x.kind === "phone");
  assert.equal(phone.raw.clips.length, 2); assert.equal(phone.occurred_at, phone.raw.clips[1].at, "the newest one is shown"); assert.equal(phone.place, "Main Street, Testville, TX");
  assert.equal((await round()).calls, 0, "the same events again change nothing"); assert.equal(db.samsara_inbox.find((x) => x.kind === "phone").times, 2);
  samsara.callPages = [[ev("MobileUsage", 2)]]; await round(); assert.equal(db.samsara_inbox.find((x) => x.kind === "phone").times, 3);
});
test("a new driver on the truck gets a card of their own", async () => {
  samsara.callPages = [[ev("MobileUsage", 60)]]; await round();
  db.vehicles.find((v) => v.truck_number === "10001").assigned_driver_id = "d2";
  samsara.callPages = [[ev("MobileUsage", 5)]]; await round();
  assert.deepEqual(box(), [["10001", "phone", 1, "d1", "new"], ["10001", "phone", 1, "d2", "new"]]);
});
test("dismissed, old, foreign and other events are left out; a truck without a driver is kept", async () => {
  samsara.callPages = [[ev("Drowsy", 30, "10001", { eventState: "dismissed" }), ev("Drowsy", 60 * 24 * 5), ev("Drowsy", 30, "77777"), ev("GenericDistraction"), ev("Drowsy", 30, "90001")]];
  assert.equal((await round()).calls, 1); assert.deepEqual(box(), [["90001", "drowsy", 1, null, "new"]]);
});
test("I called: in the safety log, coached, with who called; a second press is refused", async () => {
  samsara.callPages = [[ev("Drowsy", 90), ev("Drowsy", 30)]]; await round();
  const id = db.samsara_inbox[0].id;
  for (const who of [null, "disp"]) assert.ok([401, 403].includes((await act("called", { id }, who)).status));
  assert.equal((await act("called", { id })).ok, true);
  const [e] = db.safety_events;
  assert.deepEqual([e.event_type, e.severity, e.action_taken, e.driver_id, e.status], ["Drowsy / tired", "critical", "coached", "d1", "open"]);
  assert.match(e.description, /Samsara drowsy[\s\S]*Marked 2 times[\s\S]*Called by admin@example\.test/);
  assert.equal((await act("called", { id })).status, 409); assert.equal(db.safety_events.length, 1);
  await round(); assert.equal(box().length, 1, "the same events do not come back after the call");
  samsara.callPages = [[ev("Drowsy", 1)]]; await round(); assert.deepEqual(box().map((b) => [b[2], b[4]]), [[2, "logged"], [1, "new"]], "a new one starts a new card");
});
test("Camera was wrong: nothing in the log, and it can be put back", async () => {
  samsara.callPages = [[ev("NoSeatbelt")]]; await round(); const id = db.samsara_inbox[0].id;
  assert.equal((await act("skip", { id })).ok, true); await round();
  assert.deepEqual([box().length, db.safety_events.length, db.samsara_inbox[0].status], [1, 0, "skipped"]);
  assert.equal((await act("restore", { id })).ok, true); assert.equal(db.samsara_inbox[0].status, "new");
});
test("NEVER TEXTED: not by Send, not as a rolling stop, not with a wording, not automatically", async () => {
  samsara.callPages = [[ev("Drowsy"), ev("MobileUsage"), ev("NoSeatbelt")]]; await round();
  assert.equal(CALL_KINDS.filter((k) => TEXT_KINDS.includes(k)).length, 0);
  for (const row of [...db.samsara_inbox]) {
    assert.equal((await act("send", { id: row.id, parts: ["Hi Alex."] })).ok, false);
    assert.equal((await act("log_only", { id: row.id })).ok, false);
    assert.equal((await act("set_kind", { id: row.id, kind: "rolling_stop" })).ok, false, "cannot be turned into something that is texted");
    assert.equal((await act("set_auto", { kind: row.kind, on: true })).ok, false);
    assert.equal((await act("save_template", { kind: row.kind, parts: ["Hi."], approve: true })).ok, false);
  }
  // Even with the switches and an approved wording forced into the database by hand.
  const since = ago(600), rule = { since, by: "admin", email: "a" };
  cfg().auto_on = { drowsy: rule, phone: rule, seat_belt: rule, speeding: rule, rolling_stop: rule, red_light: rule };
  for (const kind of CALL_KINDS) db.safety_text_templates.push({ kind, parts: ["Hi {name}."], approved_at: since });
  for (const t of db.safety_text_templates) t.approved_at = since;
  samsara.callPages = [[ev("Drowsy", 3), ev("MobileUsage", 3), ev("NoSeatbelt", 3)]]; await round(); await round();
  assert.deepEqual(texts, []); assert.deepEqual(db.sms_notifications, []); assert.ok(db.samsara_inbox.every((x) => x.status === "new"));
});
test("a problem here is named and never stops the speeding and stop alerts", async () => {
  samsara.callsDown = true; samsara.pages = [[{ ...ev("RollingStop"), id: "stop-1" }]];
  const r = await round();
  assert.deepEqual([r.ok, r.added, r.calls], [true, 1, null]); assert.equal(cfg().last_poll_error, null); assert.ok(cfg().calls_error); assert.equal(cfg().calls_polled_to, null);
  samsara.callsDown = false; samsara.callPages = [[ev("Drowsy", 50)]];
  assert.equal((await round()).calls, 1, "caught up afterwards"); assert.equal(cfg().calls_error, null);
});
test("the texted list never takes these, and this list never takes those", () => {
  for (const l of Object.keys(CALL_LABELS)) { assert.equal(parseSafetyEvent(ev(l)).type, "ignored"); assert.equal(parseCallEvent(ev(l)).type, "violation"); }
  for (const l of ["RollingStop", "RanRedLight", "LightSpeeding"]) assert.equal(parseCallEvent(ev(l)).type, "ignored");
  for (const junk of [null, 1, [], {}, { id: "x" }, { id: "x", startMs: ago(1), behaviorLabels: "Drowsy" }]) assert.equal(parseCallEvent(junk).type, "ignored");
  assert.equal(parseCallEvent({ ...ev("Drowsy"), inboxEventUrl: "https://evil.example/x", incidentReportUrl: "javascript:alert(1)" }).row.incident_url, null);
});
test("the page and the server use the same numbers, and the migration the same kinds", () => {
  const page = fs.readFileSync(new URL("../../../js/samsara.js", import.meta.url), "utf8"), sql = fs.readFileSync(new URL("../../migrations/039_samsara_call_alerts.sql", import.meta.url), "utf8");
  assert.deepEqual(Function("return " + /CALL_FROM=(\{[^}]+\})/.exec(page)[1])(), CALL_FROM); assert.deepEqual(CALL_FROM, { drowsy: 1, phone: 3, seat_belt: 3 });
  assert.deepEqual(/kind not in \(([^)]+)\)/.exec(sql)[1].replace(/'/g, "").split(","), CALL_KINDS);
  const app = fs.readFileSync(new URL("../../../js/app.js", import.meta.url), "utf8");
  for (const t of ["Drowsy / tired", "Phone / distracted", "No seatbelt"]) assert.ok(app.includes(`['${t}','camera'`), t);
});
