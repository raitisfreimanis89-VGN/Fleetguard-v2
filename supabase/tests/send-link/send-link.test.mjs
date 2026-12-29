// node --test supabase/tests/send-link/
// The real driver-send-link code with a pretend database and a pretend SMS bot
// that sends one text at a time and holds 10, like the real one. No text is sent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const src = (f) => stripTypeScriptTypes(fs.readFileSync(new URL(`../../functions/${f}`, import.meta.url), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
const swap = (s, a, b) => { assert.equal(s.split(a).length, 2, `${a} not found once`); return s.replace(a, b); };
// Same code, shorter waits.
let code = src("driver-send-link/index.ts");
code = swap(code, "SEND_MS  = 130_000", "SEND_MS = 600");
code = swap(code, "RETRY_MS = 15_000", "RETRY_MS = 40");
code = swap(code, "Date.now(), 1_000)", "Date.now(), 1)");
const all = src("_shared/common.ts") + "\n" + code;

const env = { SUPABASE_URL: "x", SERVICE_ROLE_KEY: "service", SUPABASE_ANON_KEY: "anon", GV_SERVICE_URL: "http://bot", GV_SERVICE_SECRET: "s" };
const D1 = "d1", D2 = "d2", V1 = "v1";

function world({ botMs = 20, mode = "ok", max = 10 } = {}) {
  const w = { texts: [], bg: [], bot: { mode, depth: 0, chain: Promise.resolve() }, n: 0, clock: 0 };
  w.db = {
    profiles: [{ id: "disp", role: "dispatcher" }, { id: "viewer", role: "viewer" }],
    driver_phones: [{ driver_id: D1, phone_number: "+15555550101", sms_hold: false }, { driver_id: D2, phone_number: "+15555550102", sms_hold: false }],
    drivers: [{ id: D1, name: "Test One" }, { id: D2, name: "Test Two" }],
    vehicles: [{ id: V1, truck_number: "10001", assigned_dispatcher: "Dana", assigned_driver_id: D1 }],
    dispatcher_phones: [{ dispatcher_name: "Dana", phone_number: "+15555550199", sms_hold: false }], link_sends: [],
  };
  const from = (t) => {
    const f = []; let op = "select", val, sort = [], lim = Infinity, one = false;
    const run = () => {
      const hit = (r) => f.every((p) => p(r));
      if (op === "insert") { const r = { id: `row${++w.n}`, created_at: new Date(Date.now() + ++w.clock / 1000).toISOString(), ...val }; w.db[t].push(r); return { data: one ? { ...r } : null, error: null }; }
      if (op === "delete") { w.db[t] = w.db[t].filter((r) => !hit(r)); return { data: null, error: null }; }
      if (op === "update") { w.db[t].filter(hit).forEach((r) => Object.assign(r, val)); return { data: null, error: null }; }
      const rows = w.db[t].filter(hit).sort((a, b) => { for (const k of sort) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1; return 0; }).slice(0, lim).map((r) => ({ ...r }));
      return { data: one ? rows[0] ?? null : rows, error: null };
    };
    const q = { select: () => q, insert: (v) => (op = "insert", val = v, q), update: (v) => (op = "update", val = v, q), delete: () => (op = "delete", q),
      eq: (k, v) => (f.push((r) => r[k] === v), q), in: (k, v) => (f.push((r) => v.includes(r[k])), q), gte: (k, v) => (f.push((r) => r[k] >= v), q),
      order: (k) => (sort.push(k), q), limit: (n) => (lim = n, q), single: () => (one = true, q), maybeSingle: () => (one = true, q),
      then: (ok, bad) => new Promise((r) => setTimeout(r, 1)).then(run).then(ok, bad) };
    return q;
  };
  const createClient = (_u, key, o) => key === "service" ? { from } : { auth: { getUser: async () => { const id = o.global.headers.Authorization.slice(7); return id === "nobody" ? { data: { user: null }, error: {} } : { data: { user: { id, email: id + "@example.test" } } }; } } };
  const fetchBot = async (_url, init) => {
    const m = JSON.parse(init.body), b = w.bot;
    if (b.mode === "down") throw new TypeError("connection refused");
    if (b.mode === "refuse") return { ok: false, status: 500, json: async () => ({}) };
    if (b.mode === "tunnel") return { ok: false, status: 524, json: async () => ({}) };
    if (b.depth >= max) return { ok: false, status: 503, json: async () => ({}) };
    b.depth++;
    const job = b.chain.then(() => new Promise((r) => setTimeout(r, botMs))).then(() => { w.texts.push(m); b.depth--; });
    b.chain = job;                                   // keeps going even if the caller hangs up
    await Promise.race([job, new Promise((_, no) => init.signal?.addEventListener("abort", () => no(init.signal.reason)))]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  let handler;
  new Function("Deno", "createClient", "serve", "fetch", "EdgeRuntime", "console", all)(
    { env: { get: (k) => env[k] } }, createClient, (h) => { handler = h; }, fetchBot, { waitUntil: (p) => w.bg.push(p) }, { warn() {}, error() {}, log() {} });
  globalThis.EdgeRuntime = { waitUntil: (p) => w.bg.push(p) };
  w.press = async (who = "disp", driverId = D1, vehicleId = V1) => {
    const t = Date.now();
    const r = await handler(new Request("http://x/", { method: "POST", headers: { Authorization: "Bearer " + who, "Content-Type": "application/json" }, body: JSON.stringify({ driverId, vehicleId }) }));
    return { http: r.status, ms: Date.now() - t, ...(await r.json()) };
  };
  w.settle = async () => { while (w.bg.length) await w.bg.shift(); await w.bot.chain; };
  w.toDriver = (p = "+15555550101") => w.texts.filter((x) => x.to === p).length;
  return w;
}

test("answers before the text is out, then marks it sent and tells the dispatcher", async () => {
  const w = world({ botMs: 200 });
  const r = await w.press();
  assert.equal(r.http, 200); assert.equal(r.status, "sending"); assert.ok(r.ms < 150, `took ${r.ms} ms`);
  assert.equal(w.db.link_sends[0].status, "sending");
  await w.settle();
  assert.equal(w.db.link_sends[0].status, "sent");
  assert.equal(w.toDriver(), 1); assert.equal(w.toDriver("+15555550199"), 1);
  assert.match(w.texts[0].body, /Truck #10001: tap to start your inspection https:\/\/fleetguards\.app\/driver\/10001$/);
});

test("28 Dec again: 11 presses in a row give the driver one text", async () => {
  const w = world();
  const rs = await Promise.all(Array.from({ length: 11 }, () => w.press()));
  await w.settle();
  assert.equal(w.toDriver(), 1);
  assert.equal(rs.filter((r) => r.already).length, 10); assert.ok(rs.every((r) => r.ok));
  assert.equal(w.db.link_sends.length, 1);
});

test("a second press after it was sent is stopped for 5 minutes, then allowed", async () => {
  const w = world();
  await w.press(); await w.settle();
  const again = await w.press(); assert.equal(again.already, true); assert.equal(again.status, "sent");
  w.db.link_sends[0].created_at = new Date(Date.now() - 5 * 60_000 - 1000).toISOString();
  const later = await w.press(); assert.equal(later.already, undefined); await w.settle();
  assert.equal(w.toDriver(), 2);
});

test("another driver is not held back", async () => {
  const w = world();
  await Promise.all([w.press(), w.press("disp", D2, "")]); await w.settle();
  assert.equal(w.toDriver(), 1); assert.equal(w.toDriver("+15555550102"), 1);
});

test("a real failure is marked failed and can be tried again at once", async () => {
  for (const mode of ["down", "refuse"]) {
    const w = world({ mode });
    await w.press(); await w.settle();
    assert.equal(w.db.link_sends[0].status, "failed"); assert.ok(w.db.link_sends[0].error_message);
    w.bot.mode = "ok"; const r = await w.press(); assert.equal(r.already, undefined); await w.settle();
    assert.equal(w.toDriver(), 1);
  }
});

test("full line: waits for room instead of failing", async () => {
  const w = world({ max: 1, botMs: 90 });
  await Promise.all([w.press(), w.press("disp", D2, "")]); await w.settle();
  assert.deepEqual(w.db.link_sends.map((r) => r.status), ["sent", "sent"]);
});

test("bot too slow to answer: never called failed, and a new press is still stopped", async () => {
  for (const o of [{ botMs: 900 }, { mode: "tunnel" }]) {
    const w = world(o);
    await w.press(); await Promise.all(w.bg.splice(0));
    assert.equal(w.db.link_sends[0].status, "sending"); assert.match(w.db.link_sends[0].error_message, /may still go out/);
    assert.equal((await w.press()).already, true);
  }
});

test("only signed-in admins and dispatchers, and a number on hold is respected", async () => {
  const w = world();
  assert.equal((await w.press("nobody")).http, 401); assert.equal((await w.press("viewer")).http, 403);
  w.db.driver_phones[0].sms_hold = true; assert.equal((await w.press()).http, 400);
  assert.equal(w.db.link_sends.length, 0); assert.equal(w.texts.length, 0);
});
