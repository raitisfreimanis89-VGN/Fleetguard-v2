// Runs the REAL samsara-webhook, samsara-inbox and samsara-poll code against an in-memory
// database and a pretend SMS bot. Nothing reaches Supabase, Samsara or a phone.
import { registerHooks } from "node:module";
import { createHash, randomUUID } from "node:crypto";

export const POLL_KEY = "poll-key-for-tests";
const POLL_HASH = createHash("sha256").update(POLL_KEY).digest("hex");

export const db = {};
export const texts = [];                    // what the pretend bot "sent"
export const bot = { fail: null };          // null | "http" | "timeout" | (n) => boolean
export const samsara = {};   // the pretend Samsara API
export let background = [];

const DEFAULTS = {
  samsara_inbox: () => ({ status: "new", auto: false, times: 1, trip_keys: [], parts_sent: 0, message_parts: null, last_error: null, safety_event_id: null, notification_id: null,
    handled_by: null, handled_by_email: null, handled_at: null, received_at: new Date().toISOString() }),
  safety_events: () => ({ status: "open", action_taken: "none", created_at: new Date().toISOString() }),
};

export function reset() {
  texts.length = 0; bot.fail = null; background = [];
  Object.assign(samsara, { pages: [[]], callPages: [[]], callsDown: false, weeks: {}, weeksDown: false, trips: [], stats: [], trucks: [{ id: "s1" }], status: 200, deny: null, asked: [], token: "tok" });
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(db, {
    profiles: [{ id: "admin", role: "admin", banned_at: null }, { id: "disp", role: "dispatcher", banned_at: null }, { id: "view", role: "dispatcher", banned_at: null }, { id: "banned", role: "admin", banned_at: "2026-01-01" }],
    drivers: [{ id: "d1", name: "ALEX TEST DRIVER", on_vacation: false }, { id: "d2", name: "Sam Sample", on_vacation: false }, { id: "d3", name: "Vera Vacation", on_vacation: true }],
    driver_phones: [{ driver_id: "d1", phone_number: "+15550100001", sms_hold: false }, { driver_id: "d2", phone_number: "+15550100002", sms_hold: false }, { driver_id: "d3", phone_number: "+15550100003", sms_hold: false }],
    dispatcher_phones: [{ dispatcher_name: "Dana", phone_number: "+15550100009", sms_hold: false }],
    vehicles: [{ id: "v1", truck_number: "10001", assigned_driver_id: "d1", assigned_dispatcher: "Dana" }, { id: "v2", truck_number: "10002", assigned_driver_id: "d2", assigned_dispatcher: "Nobody" }, { id: "v3", truck_number: "90001", assigned_driver_id: null }, { id: "v4", truck_number: "90002", assigned_driver_id: "d3" }],
    samsara_config: [{ id: 1, key_hash: null, key_created_at: null, min_over_mph: 15, alert_kinds: {}, last_received_at: null, last_event_type: null, last_unknown_truck: null,
      miles_read_at: null, miles_error: null, auto_on: {}, auto_note: null, calls_on: false, calls_polled_to: null, calls_error: null, weeks_read_at: null, weeks_error: null, org_id: "1", poll_key_hash: POLL_HASH, polled_to: null, last_polled_at: null, last_poll_error: null }],
    safety_text_templates: ["speeding", "rolling_stop", "red_light"].map((kind) => ({ kind, approved_at: null, approved_by_email: null, parts: [
      kind === "speeding" ? "{name}, we received a high-severity Samsara speeding alert: {speed} mph in a {limit} mph zone{place} on {when}." : "{name}, we just received a critical Samsara alert for running a " + (kind === "red_light" ? "red light" : "stop sign") + "{place} on {when}.",
      "Slow down and drive safe. This has been logged in your safety file.", 'We want you home safe. Please reply "OK" once parked to confirm you received this.'] })),
    samsara_inbox: [], safety_events: [], sms_notifications: [], truck_miles: [], mileage_records: [], truck_drivers: [], coach_weeks: [], coach_marks: [], progress_weeks: [],
  });
}

// The same promise the database makes (migration 039).
function neverTexted(table, r) {
  if (table === "samsara_inbox" && ["drowsy", "phone", "seat_belt"].includes(r.kind) && (!["new", "logged", "skipped"].includes(r.status) || r.parts_sent || r.auto))
    throw new Error("violates check constraint samsara_inbox_never_texted");
}

// Just enough of the supabase-js query builder for these two functions and the page.
export function query(table) {
  if (table === "truck_miles_now") {          // the view: newest day of each truck
    db.truck_miles_now = db.truck_miles.filter((r) => !db.truck_miles.some((x) => x.vehicle_id === r.vehicle_id && x.day > r.day));
  }
  const q = { op: "select", filters: [], opts: {} };
  const val = (s) => (s === "null" ? null : s);
  const cond = (s) => {                       // one PostgREST condition: col.op.value
    const m = /^(\w+)\.(eq|lt|gte|in|is)\.(.*)$/s.exec(s); if (!m) throw new Error("fake db: " + s);
    const [, c, op, v] = m;
    if (op === "in") { const l = v.replace(/^\(|\)$/g, "").split(","); return (r) => l.includes(String(r[c])); }
    if (op === "is") return (r) => (r[c] ?? null) === val(v);
    if (op === "eq") return (r) => String(r[c]) === v;
    return (r) => r[c] !== null && (op === "lt" ? Date.parse(r[c]) < Date.parse(v) : Date.parse(r[c]) >= Date.parse(v));
  };
  const split = (s) => { const out = []; let d = 0, cur = ""; for (const ch of s) { if (ch === "(") d++; if (ch === ")") d--; if (ch === "," && !d) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out; };
  const or = (s) => { const any = split(s).map((x) => { const a = /^and\((.*)\)$/s.exec(x); if (!a) return cond(x); const all = split(a[1]).map(cond); return (r) => all.every((f) => f(r)); }); return (r) => any.some((f) => f(r)); };
  const run = () => {
    const rows = (db[table] ??= []);
    const add = (r) => { const n = { id: randomUUID(), ...(DEFAULTS[table]?.() ?? {}), ...structuredClone(r) }; rows.push(n); return n; };
    let out;
    if (q.op === "insert") out = [add(q.row)];
    else if (q.op === "upsert") {
      const cols = q.opts.onConflict.split(",");
      out = [q.row].flat().flatMap((n) => {
        const old = rows.find((r) => cols.every((c) => r[c] === n[c]));
        return !old ? [add(n)] : q.opts.ignoreDuplicates ? [] : [Object.assign(old, structuredClone(n))];
      });
    }
    else {
      out = rows.filter((r) => q.filters.every((f) => f(r)));
      if (q.op === "update") out.forEach((r) => { neverTexted(table, { ...r, ...q.row }); Object.assign(r, structuredClone(q.row)); });
      if (q.sort) out = [...out].sort((a, b) => (a[q.sort.c] < b[q.sort.c] ? -1 : 1) * (q.sort.asc ? 1 : -1));
      if (q.max) out = out.slice(0, q.max);
    }
    out = structuredClone(out);
    if (q.one) return out.length === 1 ? { data: out[0], error: null } : { data: null, error: q.one === "single" ? { message: "not one row" } : null };
    return { data: out, error: null };
  };
  const b = {
    select: () => b, insert: (r) => (q.op = "insert", q.row = r, b), update: (r) => (q.op = "update", q.row = r, b),
    upsert: (r, o) => (q.op = "upsert", q.row = r, q.opts = o, b),
    eq: (c, v) => (q.filters.push((r) => r[c] === v), b), neq: (c, v) => (q.filters.push((r) => r[c] !== v), b),
    overlaps: (c, l) => (q.filters.push((r) => (r[c] ?? []).some((x) => l.includes(x))), b),
    in: (c, l) => (q.filters.push((r) => l.includes(r[c])), b), gte: (c, v) => (q.filters.push(cond(`${c}.gte.${v}`)), b),
    is: (c, v) => (q.filters.push((r) => (r[c] ?? null) === val(String(v))), b), or: (s) => (q.filters.push(or(s)), b),
    order: (c, o) => (q.sort = { c, asc: o?.ascending !== false }, b), limit: (n) => (q.max = n, b),
    single: () => (q.one = "single", b), maybeSingle: () => (q.one = "maybe", b),
    then: (ok, bad) => Promise.resolve().then(run).then(ok, bad),
  };
  return b;
}

// ── load the functions ──
const handlers = [];
globalThis.__fake = {
  serve: (h) => handlers.push(h),
  createClient: (_u, _k, o) => {
    const user = /^Bearer (.+)$/.exec(o?.global?.headers?.Authorization ?? "")?.[1];
    return { from: query, auth: { getUser: async () => (db.profiles.some((p) => p.id === user) ? { data: { user: { id: user, email: user + "@example.test" } }, error: null } : { data: { user: null }, error: { message: "bad" } }) } };
  },
};
globalThis.Deno = { env: { get: (k) => ({ GV_SERVICE_URL: "http://bot.test", GV_SERVICE_SECRET: "bot", SAMSARA_API_TOKEN: samsara.token })[k] ?? "x" } };
globalThis.EdgeRuntime = { waitUntil: (p) => background.push(p) };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.samsara.com/")) {
    const u = new URL(url), n = Number(u.searchParams.get("after") ?? 0);
    samsara.asked.push({ url: u, auth: init.headers.Authorization });
    if (samsara.status === "timeout") throw new Error("timeout");
    if (samsara.status !== 200) return new Response('{"message":"no"}', { status: samsara.status });
    if (samsara.deny && u.pathname.includes(samsara.deny)) return new Response('{"message":"no"}', { status: 403 });
    const calls = u.searchParams.get("behaviorLabels")?.includes("Drowsy");
    if (calls && samsara.callsDown) return new Response('{"message":"no"}', { status: 400 });
    if (u.pathname === "/safety-scores/vehicles") return samsara.weeksDown ? new Response('{"message":"no"}', { status: 500 }) : Response.json({ data: samsara.weeks[u.searchParams.get("startTime").slice(0, 10)] ?? [], pagination: { endCursor: "", hasNextPage: false } });
    const pages = calls ? samsara.callPages : u.pathname === "/safety-events/stream" ? samsara.pages : u.pathname === "/fleet/vehicles" ? [samsara.trucks] : u.pathname === "/fleet/vehicles/stats" ? [samsara.stats] : [samsara.trips];
    return Response.json({ data: pages[n] ?? [], pagination: { endCursor: String(n + 1), hasNextPage: n + 1 < pages.length } });
  }
  if (!String(url).startsWith("http://bot.test")) return realFetch(url, init);
  const m = JSON.parse(init.body), n = texts.length + 1;
  const f = typeof bot.fail === "function" ? (bot.fail(n) ? "http" : null) : bot.fail;
  if (f === "timeout") throw new Error("timeout");
  if (f === "http") return new Response("{}", { status: 503 });
  if (bot.delay) await new Promise((r) => setTimeout(r, bot.delay));
  texts.push(m);
  return Response.json({ ok: true });
};
registerHooks({
  resolve: (s, c, next) => (s.startsWith("https://deno.land/") ? { url: "data:text/javascript,export const serve=globalThis.__fake.serve", shortCircuit: true }
    : s.startsWith("https://esm.sh/") ? { url: "data:text/javascript,export const createClient=globalThis.__fake.createClient", shortCircuit: true } : next(s, c)),
});
reset();
await import("../../functions/samsara-webhook/index.ts");
await import("../../functions/samsara-inbox/index.ts");
await import("../../functions/samsara-poll/index.ts");
export const [webhook, inbox, poll] = handlers;
export async function settle() { while (background.length) await background.shift(); }
