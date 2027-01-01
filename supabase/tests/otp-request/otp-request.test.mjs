// node --test supabase/tests/otp-request/
// The real driver-otp-request code with a pretend database and a pretend SMS bot.
// No text is sent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const src = (f) => stripTypeScriptTypes(fs.readFileSync(new URL(`../../functions/${f}`, import.meta.url), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
const all = src("_shared/common.ts") + "\n" + src("driver-otp-request/index.ts");

const env = { SUPABASE_URL: "x", SERVICE_ROLE_KEY: "service", GV_SERVICE_URL: "http://bot", GV_SERVICE_SECRET: "s" };
const P1 = "+15555550101", P2 = "+15555550102", HELD = "+15555550103", UNKNOWN = "+15555550150";
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;

function world() {
  const w = { texts: [], bg: [], logs: [], n: 0, clock: 0, fail: () => false };
  w.db = {
    driver_phones: [{ phone_number: P1, sms_hold: false }, { phone_number: P2, sms_hold: false }, { phone_number: HELD, sms_hold: true }],
    driver_otp_codes: [],
  };
  const from = (t) => {
    const f = []; let op = "select", val, sort = [], lim = Infinity, one = false;
    const run = () => {
      if (w.fail(t, op)) return { data: null, error: { message: "pretend failure" } };
      const hit = (r) => f.every((p) => p(r));
      if (op === "insert") { const r = { id: `row${String(++w.n).padStart(4, "0")}`, created_at: new Date(Date.now() + Math.floor(++w.clock / 1000)).toISOString(), consumed_at: null, attempts: 0, ...val }; w.db[t].push(r); return { data: one ? { ...r } : null, error: null }; }
      if (op === "delete") { w.db[t] = w.db[t].filter((r) => !hit(r)); return { data: null, error: null }; }
      const rows = w.db[t].filter(hit).sort((a, b) => { for (const [k, up] of sort) if (a[k] !== b[k]) return (a[k] < b[k] ? -1 : 1) * (up ? 1 : -1); return 0; }).slice(0, lim).map((r) => ({ ...r }));
      return { data: one ? rows[0] ?? null : rows, error: null };
    };
    const q = { select: () => q, insert: (v) => (op = "insert", val = v, q), delete: () => (op = "delete", q),
      eq: (k, v) => (f.push((r) => r[k] === v), q), gte: (k, v) => (f.push((r) => r[k] >= v), q),
      order: (k, o) => (sort.push([k, o?.ascending !== false]), q), limit: (n) => (lim = n, q), single: () => (one = true, q), maybeSingle: () => (one = true, q),
      then: (ok, bad) => new Promise((r) => setTimeout(r, 1)).then(run).then(ok, bad) };
    return q;
  };
  const fetchBot = async (_url, init) => { w.texts.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const log = (...a) => w.logs.push(a.join(" "));
  let handler;
  globalThis.EdgeRuntime = { waitUntil: (p) => w.bg.push(p) };
  new Function("Deno", "createClient", "serve", "fetch", "console", all)(
    { env: { get: (k) => env[k] } }, () => ({ from }), (h) => { handler = h; }, fetchBot, { warn: log, error: log, log });
  // Every answer must look the same, whatever happened inside.
  w.ask = async (phone = P1) => {
    const r = await handler(new Request("http://x/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone }) }));
    assert.equal(r.status, 200); assert.equal(await r.text(), '{"ok":true}');
    await Promise.all(w.bg.splice(0));
  };
  // Codes that were texted earlier, given as how long ago.
  w.past = (phone, ...ages) => ages.forEach((ms) => w.db.driver_otp_codes.push({ id: `old${String(++w.n).padStart(4, "0")}`, phone, created_at: new Date(Date.now() - ms).toISOString(), consumed_at: null, attempts: 0 }));
  w.rows = (phone = P1) => w.db.driver_otp_codes.filter((r) => r.phone === phone);
  w.to = (phone = P1) => w.texts.filter((x) => x.to === phone).length;
  return w;
}
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test("a number on file gets one text, and the saved row is for that code", async () => {
  const w = world();
  await w.ask("(555) 555-0101");
  assert.equal(w.to(), 1); assert.equal(w.rows().length, 1); assert.equal(w.logs.length, 0);
  const code = w.texts[0].body.match(/^FleetGuard code: (\d{6})\n/)[1];
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${P1}:${code}`))).toString("hex");
  assert.equal(w.rows()[0].code_hash, hash); assert.ok(!JSON.stringify(w.rows()[0]).includes(`"${code}"`));
});

test("unknown, held and broken numbers get the same answer and no text", async () => {
  const w = world();
  for (const p of [UNKNOWN, HELD, "", "abc"]) await w.ask(p);
  assert.equal(w.texts.length, 0); assert.equal(w.db.driver_otp_codes.length, 0);
});

test("30 second wait still works", async () => {
  const w = world();
  w.past(P1, 25 * SEC); await w.ask(); assert.equal(w.to(), 0);
  w.db.driver_otp_codes = []; w.past(P1, 31 * SEC); await w.ask(); assert.equal(w.to(), 1);
});

test("one number: 5 in an hour, the 6th waits until the oldest is an hour old", async () => {
  const w = world();
  w.past(P1, 50 * MIN, 40 * MIN, 30 * MIN, 20 * MIN);
  await w.ask(); assert.equal(w.to(), 1, "the 5th is allowed");
  w.rows().at(-1).created_at = new Date(Date.now() - 10 * MIN).toISOString();
  await w.ask(); assert.equal(w.to(), 1, "the 6th is refused");
  assert.match(w.logs.at(-1), /hourly limit for one number/);
  w.rows()[0].created_at = new Date(Date.now() - HOUR - SEC).toISOString();
  await w.ask(); assert.equal(w.to(), 2, "allowed again");
});

test("one number: 10 in a day, the 11th waits until the oldest is a day old", async () => {
  const w = world();
  w.past(P1, ...times(9, (i) => (23 - i * 2) * HOUR));
  await w.ask(); assert.equal(w.to(), 1, "the 10th is allowed");
  w.rows().at(-1).created_at = new Date(Date.now() - 2 * HOUR).toISOString();
  await w.ask(); assert.equal(w.to(), 1, "the 11th is refused");
  assert.match(w.logs.at(-1), /daily limit for one number/);
  w.rows()[0].created_at = new Date(Date.now() - 24 * HOUR - SEC).toISOString();
  await w.ask(); assert.equal(w.to(), 2, "allowed again");
});

test("one driver at the limit does not hold back another", async () => {
  const w = world();
  w.past(P1, ...times(5, (i) => (i + 1) * 5 * MIN));
  await w.ask(P1); await w.ask(P2);
  assert.equal(w.to(P1), 0); assert.equal(w.to(P2), 1);
});

test("all numbers together: 30 in an hour, the 31st is refused", async () => {
  const w = world();
  times(29, (i) => w.past(`+1555555${1000 + i}`, (i + 2) * 2 * MIN - MIN));
  await w.ask(P1); assert.equal(w.to(P1), 1, "the 30th is allowed");
  await w.ask(P2); assert.equal(w.to(P2), 0, "the 31st is refused");
  assert.match(w.logs.at(-1), /hourly limit for all numbers/);
  w.db.driver_otp_codes.find((r) => r.phone === "+15555551028").created_at = new Date(Date.now() - HOUR - SEC).toISOString();
  await w.ask(P2); assert.equal(w.to(P2), 1, "allowed again");
});

test("11 requests at the same moment give one text and one row", async () => {
  const w = world();
  await Promise.all(times(11, () => w.ask()));
  assert.equal(w.to(), 1); assert.equal(w.rows().length, 1);
});

test("two drivers at the same moment with one place left: one text", async () => {
  const w = world();
  times(29, (i) => w.past(`+1555555${1000 + i}`, 5 * MIN));
  await Promise.all([w.ask(P1), w.ask(P2)]);
  assert.equal(w.texts.length, 1); assert.equal(w.db.driver_otp_codes.length, 30);
});

test("a refused request leaves the code the driver already has as the newest", async () => {
  const w = world();
  w.past(P1, 50 * MIN, 40 * MIN, 30 * MIN, 20 * MIN, 1 * MIN);
  const before = structuredClone(w.rows());
  await w.ask(); await Promise.all([w.ask(), w.ask()]);
  assert.equal(w.to(), 0); assert.deepEqual(w.rows(), before);
});

test("no text when the codes cannot be counted or the new one cannot be saved", async () => {
  for (const broken of ["select", "insert"]) {
    const w = world();
    w.fail = (t, op) => t === "driver_otp_codes" && op === broken;
    await w.ask(); assert.equal(w.texts.length, 0, broken); assert.equal(w.rows().length, 0, broken);
    assert.match(w.logs.at(-1), /could not/);
    w.fail = () => false; await w.ask(); assert.equal(w.to(), 1, "works again");
  }
  // The second count fails: the new row is taken out again.
  const w = world(); let saved = false;
  w.fail = (t, op) => { if (t !== "driver_otp_codes") return false; if (op === "insert") saved = true; return saved && op === "select"; };
  await w.ask(); assert.equal(w.texts.length, 0); assert.equal(w.rows().length, 0);
});

test("the log never holds a phone number", async () => {
  const w = world();
  w.past(P1, ...times(5, (i) => (i + 1) * 5 * MIN));
  await w.ask(); w.fail = (t) => t === "driver_otp_codes"; await w.ask(P2);
  assert.equal(w.logs.length, 2); assert.ok(w.logs.every((l) => !/\d{4}/.test(l)), w.logs.join("\n"));
});
