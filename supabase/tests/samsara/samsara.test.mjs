// node --test supabase/tests/samsara/samsara.test.mjs   (node 24: reads .ts directly)
import test from "node:test";
import assert from "node:assert/strict";
import { parseSamsara, badParts, dispatcherText, safetyEntry, chicagoDate, chicagoTime } from "../../functions/_shared/samsara.ts";

const cfg = { min_over_mph: 15, alert_kinds: {} };
const speeding = (over, limit = 104.607, extra = {}) => ({
  eventId: "e1", eventTime: "2026-12-29T15:00:00Z", eventType: "SpeedingEventEnded", orgId: 1, webhookId: "w",
  data: { startTime: "2026-12-29T14:54:00Z", endTime: "2026-12-29T14:58:00Z", tripStartTime: "2026-12-29T10:00:00Z",
    severityLevel: "Severe", maxSpeedOverKph: over, speedLimitPostedKph: limit, vehicle: { id: "s-1", name: "10001" }, ...extra },
});
const alert = (over = {}) => ({
  eventId: "e2", eventTime: "2026-12-29T18:00:05Z", eventType: "AlertIncident", orgId: 1, webhookId: "w",
  data: { configurationId: "cfg-1", happenedAtTime: "2026-12-29T17:58:00Z", updatedAtTime: "2026-12-29T18:00:00Z", isResolved: false,
    incidentUrl: "https://cloud.samsara.com/o/1/fleet/alerts/x",
    conditions: [{ description: "A safety event occurred", triggerId: 1, details: { safetyEvent: { vehicle: { id: "9", name: "10002" } } } }], ...over },
});

test("ping", () => assert.deepEqual(parseSamsara({ eventType: "Ping", event: { text: "Ping" } }, cfg), { type: "ping" }));

test("speeding: km/h becomes mph, and 15 over is kept", () => {
  const { type, row } = parseSamsara(speeding(24.14, 96.56), cfg);           // 15 over in a 60
  assert.equal(type, "violation");
  assert.deepEqual([row.kind, row.speed_mph, row.limit_mph, row.over_mph, row.truck_number], ["speeding", 75, 60, 15, "10001"]);
  assert.equal(row.occurred_at, "2026-12-29T14:54:00.000Z");
});
test("speeding under the limit set by VGN is dropped", () => {
  assert.equal(parseSamsara(speeding(22.5), cfg).type, "ignored");             // 14 over
  assert.equal(parseSamsara(speeding(22.5), { ...cfg, min_over_mph: 10 }).type, "violation");
});
test("speeding wrapped twice, and without a posted limit", () => {
  const b = speeding(32.2); b.data = { data: b.data };
  assert.equal(parseSamsara(b, cfg).row.over_mph, 20);
  const r = parseSamsara(speeding(32.2, null), cfg).row;
  assert.deepEqual([r.speed_mph, r.limit_mph, r.over_mph], [null, null, 20]);
});
test("the same speeding sent twice has one key; the next one has another", () => {
  const a = parseSamsara(speeding(30), cfg).row, b = parseSamsara({ ...speeding(30), eventId: "other" }, cfg).row;
  assert.equal(a.dedup_key, b.dedup_key);
  assert.notEqual(a.dedup_key, parseSamsara(speeding(30, 100, { startTime: "2026-12-29T16:00:00Z" }), cfg).row.dedup_key);
});

test("alert: behaviour read from the text", () => {
  assert.equal(parseSamsara(alert({ conditions: [{ description: "Rolling Stop", details: { x: { vehicle: { name: "10002" } } } }] }), cfg).row.kind, "rolling_stop");
  assert.equal(parseSamsara(alert({ conditions: [{ description: "Ran Red Light", details: { x: { vehicle: { name: "10002" } } } }] }), cfg).row.kind, "red_light");
});
test("alert: unknown behaviour waits for the admin, then the automation is remembered", () => {
  assert.equal(parseSamsara(alert(), cfg).row.kind, "other");
  assert.equal(parseSamsara(alert(), { ...cfg, alert_kinds: { "cfg-1": "red_light" } }).row.kind, "red_light");
  assert.equal(parseSamsara(alert(), { ...cfg, alert_kinds: { "cfg-1": "speeding" } }).row.kind, "other");
});
test("alert: truck, time, link; the later 'resolved' message is the same alert", () => {
  const r = parseSamsara(alert(), cfg).row;
  assert.deepEqual([r.truck_number, r.occurred_at, r.incident_url], ["10002", "2026-12-29T17:58:00.000Z", "https://cloud.samsara.com/o/1/fleet/alerts/x"]);
  assert.equal(r.dedup_key, parseSamsara(alert({ isResolved: true, updatedAtTime: "2026-12-29T19:00:00Z" }), cfg).row.dedup_key);
});
test("alert: a link that is not Samsara's is dropped", () => {
  for (const u of ["https://evil.example/samsara.com/", "javascript:alert(1)", "https://samsara.com.evil.example/x"]) {
    assert.equal(parseSamsara(alert({ incidentUrl: u }), cfg).row.incident_url, null);
  }
});
test("older Alert format", () => {
  const r = parseSamsara({ eventId: "x", eventMs: 1798567080000, eventType: "Alert",
    event: { alertConditionDescription: "Rolling stop", alertConditionId: "S", device: { id: 7, name: "7001" } } }, cfg).row;
  assert.deepEqual([r.kind, r.truck_number], ["rolling_stop", "7001"]);
});
test("junk never throws", () => {
  for (const b of [null, 1, "x", [], {}, { eventType: "SpeedingEventEnded" }, { eventType: "AlertIncident", data: null }, { eventType: "VehicleUpdated", data: {} }]) {
    assert.equal(parseSamsara(b, cfg).type, "ignored");
  }
  let deep = {}; for (let i = 0; i < 5000; i++) deep = { a: deep };
  assert.equal(parseSamsara({ eventType: "AlertIncident", eventTime: "2026-12-29T18:00:00Z", data: deep }, cfg).row.kind, "other");
});

test("a text with a blank, a long part or a special character cannot be sent", () => {
  assert.equal(badParts(['Sam, slow down. Reply "OK".']), null);
  assert.match(badParts(["Hi {name}"]), /blank/);
  assert.match(badParts(["Hi [Name]"]), /blank/);
  assert.match(badParts(["a".repeat(154)]), /too long/);
  assert.match(badParts(["Don\u2019t"]), /special/);
  assert.match(badParts([]), /1 to 4/);
  assert.match(badParts(["a", " "]), /empty/);
  assert.equal(badParts(["Hi {name}{place}"], true), null);
});

test("safety log entry: Chicago date and time, severity", () => {
  const base = { vehicle_id: "v", driver_id: "d", driver_name: "Alex" };
  const e = safetyEntry({ ...parseSamsara(speeding(24.14, 96.56), cfg).row, ...base });
  assert.deepEqual([e.event_date, e.event_type, e.severity], ["2026-12-29", "Speeding", "critical"]);
  assert.equal(e.description, "Samsara speeding, 8:54 AM CT\n75 mph in a 60 mph zone (+15)");
  assert.equal(safetyEntry({ ...parseSamsara(alert(), { ...cfg, alert_kinds: { "cfg-1": "rolling_stop" } }).row, ...base }).severity, "major");
  assert.equal(chicagoDate("2026-12-30T03:00:00Z"), "2026-12-29");
  assert.equal(chicagoTime("2026-07-01T15:05:00Z"), "10:05 AM CT");
});

test("dispatcher text: one message, plain letters, whatever comes in", () => {
  const r = { ...parseSamsara(alert(), { ...cfg, alert_kinds: { "cfg-1": "red_light" } }).row, driver_name: "Jos\u00e9 Sample" };
  assert.equal(dispatcherText(r), "Jose Sample #10002 - Red light, Dec 29 11:58 AM CT");
  assert.equal(dispatcherText({ ...r, kind: "rolling_stop", place: "US-287, Cameron MT" }), "Jose Sample #10002 - Rolling stop, Dec 29 11:58 AM CT, US-287, Cameron MT");
  assert.ok(dispatcherText({ ...r, place: "x".repeat(300) }).length <= 153);
  assert.match(dispatcherText({ ...parseSamsara(speeding(32.2, null), cfg).row, driver_name: null }), /^Driver #10001 - Speeding 20 over the limit, /);
});
