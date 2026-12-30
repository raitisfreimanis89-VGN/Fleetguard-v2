// node --test supabase/tests/dispatcher-copy/
// A dispatcher with "copy_driver_texts" on gets the same text right after the
// driver. Real function code, pretend database and SMS bot. No text is sent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const src = (f) => stripTypeScriptTypes(fs.readFileSync(new URL(`../../functions/${f}`, import.meta.url), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
const common = src("_shared/common.ts");
const env = { SUPABASE_URL: "x", SERVICE_ROLE_KEY: "service", SUPABASE_ANON_KEY: "anon", GV_SERVICE_URL: "http://bot", GV_SERVICE_SECRET: "s" };
const T0 = Date.parse("2026-12-30T20:00:00Z");            // a Wednesday, 2 PM in Chicago
const DANA = "+15555550199", LEE = "+15555550198", drv = (n) => `+1555555010${n}`;

// Trucks 1..n. Dana asked for copies, Lee did not. Each text costs `botMs` on a pretend clock.
function world({ fn, owners, botMs = 25_000, refuse = [] }) {
  const w = { texts: [], clock: T0, n: 0, bg: [], refuse: new Set(refuse) };
  class FakeDate extends Date { constructor(...a) { super(...(a.length ? a : [w.clock])); } static now() { return w.clock; } }
  const ids = owners.map((_, i) => i + 1), old = "2026-10-01";
  w.db = {
    profiles: [{ id: "boss", role: "admin" }],
    vehicles: ids.map((i) => ({ id: `v${i}`, truck_number: `1000${i}`, trailer_number: `2000${i}`, assigned_driver_id: `d${i}`, assigned_dispatcher: owners[i - 1], shop_since: null })),
    drivers: ids.map((i) => ({ id: `d${i}`, name: `Test ${i}`, on_vacation: false })),
    driver_phones: ids.map((i) => ({ driver_id: `d${i}`, phone_number: drv(i), sms_hold: false })),
    dispatcher_phones: [{ dispatcher_name: "Dana", phone_number: DANA, sms_hold: false, copy_driver_texts: true }, { dispatcher_name: "Lee", phone_number: LEE, sms_hold: false, copy_driver_texts: false }],
    reminder_schedules: ["brake_service", "tyre_check", "dot_inspection"].map((t) => ({ vehicle_id: null, reminder_type: t, enabled: true, interval_days: 30, warning_days_before: 7, escalation_hours: 0 })),
    vehicle_effective_schedules: [], maintenance_records: [], sms_notifications: [], link_sends: [], escalation_log: [], inspections: [],
    brake_tests: ids.map((i) => ({ vehicle_id: `v${i}`, test_date: old })), tyre_records: ids.map((i) => ({ vehicle_id: `v${i}`, photo_date: old })), service_records: ids.map((i) => ({ vehicle_id: `v${i}`, service_date: old })),
    pti_send_queue: ids.map((i) => ({ id: `q${i}`, driver_id: `d${i}`, vehicle_id: `v${i}`, phone: drv(i), truck_number: `1000${i}`, status: "pending", attempts: 0, queued_at: `2026-12-30T19:0${i}:00Z` })),
  };
  const from = (t) => {
    const f = []; let op = "select", val, sort, lim = Infinity, one = false, head = false;
    const run = () => {
      const hit = (r) => f.every((p) => p(r));
      if (op === "insert") { const r = { id: `row${++w.n}`, created_at: new Date(w.clock).toISOString(), ...val }; w.db[t].push(r); return { data: one ? { ...r } : null, error: null }; }
      if (op === "update") { const h = w.db[t].filter(hit); h.forEach((r) => Object.assign(r, val)); return { data: one ? { ...h[0] } : null, error: null }; }
      const rows = w.db[t].filter(hit).sort((a, b) => sort ? (a[sort] < b[sort] ? -1 : 1) : 0).slice(0, lim);
      return head ? { count: rows.length, error: null } : { data: one ? (rows[0] ? { ...rows[0] } : null) : rows.map((r) => ({ ...r })), error: null };
    };
    const q = { select: (_c, o) => (head = !!o?.head, q), insert: (v) => (op = "insert", val = v, q), update: (v) => (op = "update", val = v, q),
      eq: (k, v) => (f.push((r) => r[k] === v), q), is: (k, v) => (f.push((r) => r[k] === v), q), in: (k, v) => (f.push((r) => v.includes(r[k])), q),
      gte: (k, v) => (f.push((r) => r[k] >= v), q), lt: (k, v) => (f.push((r) => r[k] < v), q),
      order: (k) => (sort ??= k, q), limit: (n) => (lim = n, q), single: () => (one = true, q), maybeSingle: () => (one = true, q),
      then: (ok, bad) => Promise.resolve().then(run).then(ok, bad) };
    return q;
  };
  const createClient = (_u, key) => key === "service" ? { from } : { auth: { getUser: async () => ({ data: { user: { id: "boss", email: "boss@example.test" } } }) } };
  const bot = async (_url, init) => {
    const m = JSON.parse(init.body); w.clock += botMs;
    if (w.refuse.has(m.to)) return { ok: false, status: 500, json: async () => ({ ok: false }) };
    w.texts.push({ to: m.to, body: m.body }); return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  let handler;
  new Function("Deno", "createClient", "serve", "fetch", "Date", "console", common + "\n" + src(`${fn}/index.ts`))(
    { env: { get: (k) => env[k] } }, createClient, (h) => { handler = h; }, bot, FakeDate, { warn() {}, error() {}, log() {} });
  globalThis.EdgeRuntime = { waitUntil: (p) => w.bg.push(p) };
  w.call = async (body) => {
    const r = await handler(new Request("http://x/", { method: "POST", headers: { Authorization: "Bearer boss", "x-api-key": "s", "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    await Promise.all(w.bg.splice(0)); return r.json();
  };
  w.to = (p) => w.texts.filter((x) => x.to === p);
  return w;
}

for (const type of ["tyre_check", "brake_service", "dot_inspection"]) {
  test(`${type}: the copy comes right after the driver and is word for word the same`, async () => {
    const w = world({ fn: "send-reminders", owners: ["Dana", "Lee"] });
    const r = await w.call({ types: [type] });
    assert.deepEqual(w.texts.map((x) => x.to), [drv(1), DANA, drv(2)]);
    assert.equal(w.texts[1].body, w.texts[0].body); assert.ok(w.texts[0].body.length <= 153);
    assert.equal(w.to(LEE).length, 0);
    assert.equal(r.sent, 2); assert.equal(r.copied, 1); assert.deepEqual(r.errors, []);
  });
}

test("no run sends more than 4 texts, and the next runs reach everybody once", async () => {
  const owners = ["Lee", "Dana", "Dana", "Dana", "Lee", "Dana", "Lee", "Dana"];
  const w = world({ fn: "send-reminders", owners });
  for (let i = 0; i < 6; i++) { const n = w.texts.length; await w.call({ types: ["tyre_check"] }); assert.ok(w.texts.length - n <= 4, `run ${i}: ${w.texts.length - n} texts`); }
  owners.forEach((_, i) => assert.equal(w.to(drv(i + 1)).length, 1, `driver ${i + 1}`));
  assert.equal(w.to(DANA).length, 5); assert.equal(w.to(LEE).length, 0);
  assert.equal(new Set(w.to(DANA).map((x) => x.body)).size, 5);
  assert.ok(w.db.sms_notifications.every((n) => n.status === "sent"));
});

test("driver's text failed: no copy. Copy failed: reported, and the driver is not texted again", async () => {
  const a = world({ fn: "send-reminders", owners: ["Dana"], refuse: [drv(1)] });
  await a.call({ types: ["brake_service"] });
  assert.equal(a.texts.length, 0); assert.equal(a.db.sms_notifications[0].status, "failed");
  const b = world({ fn: "send-reminders", owners: ["Dana"], refuse: [DANA] });
  const r = await b.call({ types: ["brake_service"] }); await b.call({ types: ["brake_service"] });
  assert.equal(b.to(drv(1)).length, 1); assert.match(r.errors[0], /^Copy to Dana failed for 10001/);
});

test("no copy when the dispatcher is on hold, unknown or missing, or the column is not there yet", async () => {
  for (const change of [(w) => { w.db.dispatcher_phones[0].sms_hold = true; }, (w) => { w.db.dispatcher_phones.shift(); }, (w) => { w.db.vehicles[0].assigned_dispatcher = null; }, (w) => { delete w.db.dispatcher_phones[0].copy_driver_texts; }]) {
    const w = world({ fn: "send-reminders", owners: ["Dana"] }); change(w);
    await w.call({ types: ["brake_service"] });
    assert.deepEqual(w.texts.map((x) => x.to), [drv(1)]);
  }
});

test("single PTI link: same text for Dana, the usual short note for Lee", async () => {
  const w = world({ fn: "driver-send-link", owners: ["Dana", "Lee"] });
  await w.call({ driverId: "d1", vehicleId: "v1" }); await w.call({ driverId: "d2", vehicleId: "v2" });
  assert.deepEqual(w.texts.map((x) => x.to), [drv(1), DANA, drv(2), LEE]);
  assert.equal(w.texts[1].body, w.texts[0].body); assert.match(w.texts[1].body, /driver\/10001$/);
  assert.match(w.texts[3].body, /^FleetGuard - pre-trip link sent to Test 2/);
});

test("PTI links to all: copies for Dana only, and a wave ends before the time limit", async () => {
  const w = world({ fn: "pti-queue", owners: ["Dana", "Lee", "Dana", "Dana", "Lee"] });
  for (let i = 0; i < 4; i++) { const t = w.clock; await w.call({ action: "drain" }); assert.ok(w.clock - t <= 135_000, `wave ${i}: ${(w.clock - t) / 1000} s`); }
  assert.deepEqual(w.texts.map((x) => x.to), [drv(1), DANA, drv(2), drv(3), DANA, drv(4), DANA, drv(5)]);
  assert.ok(w.db.pti_send_queue.every((q) => q.status === "sent")); assert.equal(w.db.link_sends.length, 5);
});
