// samsara-poll — asks Samsara for new violations and puts them in samsara_inbox,
// where an admin decides (samsara-inbox). It sends a text itself only for a violation
// an admin switched to automatic, within the limits in pickAuto (_shared/samsara.ts).
//
// Two lists: rolling stops and red lights from the safety events (minutes after
// they happen), speeding from the speeding intervals (when the trip has ended).
// Speeding in the safety events is not used: it comes without a speed, and
// Samsara's "light" there can be 17 mph over.
//
// About once an hour it also reads every truck's odometer into truck_miles, and when
// an admin switched it on (calls_on) the drowsy, phone and seat belt events, which
// wait for a call and are never texted. Every few hours it reads each truck's week for
// Weekly coaching (coach_weeks). A problem there never holds up the alerts.
//
// pg_cron calls it every 5 minutes (migration 035) with the header x-poll-key;
// only that key's SHA-256 is stored where this function reads it.
// SAMSARA_API_TOKEN is a read-only Samsara token limited to VGN's trucks.
// Deploy with --no-verify-jwt.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { bgRun, sha256Hex } from "../_shared/common.ts";
import { addDays, badParts, CALL_KINDS, CALL_LABELS, chicagoDate, chicagoMidnight, fillParts, parseCallEvent, parseOdometer, parseSafetyEvent, parseSpeedingTrip, parseWeek, pickAuto, weekStarts, STOP_LABELS, TEXT_KINDS, type SpeedingTrip, type Violation } from "../_shared/samsara.ts";
import { sendAlert } from "../_shared/samsara-send.ts";

const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SERVICE_ROLE_KEY")!);
const HOUR = 60 * 60_000;
// Look further back each time, so late ones are not missed. A trip carries its
// own end time, not the time Samsara got it, so trips need more.
const STOPS_BACK = 1 * HOUR, TRIPS_BACK = 12 * HOUR;
const OLD_MS = 24 * HOUR;       // an old event that was only edited in Samsara is not a new violation
const MAX_PAGES = 40;
const MILES_EVERY = 55 * 60_000;
const WEEKS_EVERY = 3 * HOUR - 5 * 60_000;
const WEEK_SETTLES = 36 * HOUR;     // trips can reach Samsara late; after this a finished week is not read again
const CLIPS_MAX = 60;                // links kept per card, the newest ones
const AUTO_BUSY = 150_000;           // no new text after this, so the round ends before Supabase stops it

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const check = (error: { message: string } | null, what: string) => { if (error) throw new Error(`${what}: ${error.message}`); };

/** Plain words for the setup panel. The token itself is never written anywhere. */
class SamsaraError extends Error {}

async function readAll(token: string, path: string, permission: string, params: Record<string, string>): Promise<any[]> {
  const rows: any[] = [];
  let after = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ ...params, ...(after ? { after } : {}) });
    let res: Response;
    try { res = await fetch(`https://api.samsara.com${path}?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }); }
    catch { throw new SamsaraError("Samsara did not answer."); }
    if (!res.ok) {
      console.error("samsara", path, res.status, (await res.text()).slice(0, 300));
      throw new SamsaraError(res.status === 401 ? "Samsara did not accept the key."
        : res.status === 403 ? `The Samsara key needs the permission ${permission}.` : `Samsara answered with an error (HTTP ${res.status}).`);
    }
    const body = await res.json();
    if (Array.isArray(body?.data)) rows.push(...body.data);
    if (!body?.pagination?.hasNextPage || !body.pagination.endCursor) return rows;
    after = body.pagination.endCursor;
  }
  throw new SamsaraError("Samsara sent more than FleetGuard can read at once.");
}

const readStops = (token: string, since: Date, to: Date) =>
  readAll(token, "/safety-events/stream", "Read Safety Events & Scores", {
    startTime: new Date(since.getTime() - STOPS_BACK).toISOString(), endTime: to.toISOString(),
    queryByTimeField: "updatedAtTime", behaviorLabels: STOP_LABELS.join(","), includeAsset: "true",
  });

async function readTrips(token: string, since: Date, to: Date): Promise<any[]> {
  const ids = (await readAll(token, "/fleet/vehicles", "Read Vehicles", { limit: "512" })).map((v) => v.id).filter(Boolean);
  const trips: any[] = [];
  for (let i = 0; i < ids.length; i += 50) {          // Samsara takes 50 trucks at a time
    trips.push(...await readAll(token, "/speeding-intervals/stream", "Read Speeding Intervals", {
      assetIds: ids.slice(i, i + 50).join(","), includeAsset: "true",
      startTime: new Date(since.getTime() - TRIPS_BACK).toISOString(), endTime: to.toISOString(),
    }));
  }
  return trips;
}

/** Hourly odometers, one line per truck and day. Never throws: returns how many were saved, or null when it was not time yet or failed. */
async function saveMiles(token: string, last: string | null, started: Date): Promise<number | null> {
  if (last && started.getTime() - Date.parse(last) < MILES_EVERY) return null;
  const note = (row: Record<string, unknown>) => svc.from("samsara_config").update(row).eq("id", 1);
  try {
    const read = (await readAll(token, "/fleet/vehicles/stats", "Read Vehicle Statistics", { types: "obdOdometerMeters" })).map(parseOdometer).filter((r) => r !== null);
    const trucks = await svc.from("vehicles").select("id, truck_number").in("truck_number", read.map((r) => r.truck_number));
    check(trucks.error, "truck lookup");
    const rows = trucks.data!.map((t: any) => {
      const { miles, read_at } = read.find((r) => r.truck_number === t.truck_number)!;
      return { vehicle_id: t.id, day: chicagoDate(read_at), miles, read_at };
    });
    if (rows.length) check((await svc.from("truck_miles").upsert(rows, { onConflict: "vehicle_id,day" })).error, "miles save");
    await note({ miles_read_at: started.toISOString(), miles_error: null });
    return rows.length;
  } catch (e) {
    console.error("samsara-poll miles:", (e as Error).message);
    await note({ miles_error: e instanceof SamsaraError ? e.message : "FleetGuard could not save the miles." });
    return null;
  }
}

/**
 * Drowsy, phone and seat belt events: one waiting card per truck, driver and kind, with
 * every clip on it, until an admin called or said the camera was wrong. Has its own start
 * time and its own error, and never throws: the texted violations do not depend on it.
 */
async function saveCalls(token: string, cfg: any, started: Date): Promise<number | null> {
  if (!cfg.calls_on) return null;
  const note = (row: Record<string, unknown>) => svc.from("samsara_config").update(row).eq("id", 1);
  try {
    const since = cfg.calls_polled_to ? Date.parse(cfg.calls_polled_to) : started.getTime() - OLD_MS;
    const events = await readAll(token, "/safety-events/stream", "Read Safety Events & Scores", {
      startTime: new Date(since - STOPS_BACK).toISOString(), endTime: started.toISOString(),
      queryByTimeField: "updatedAtTime", behaviorLabels: Object.keys(CALL_LABELS).join(","), includeAsset: "true",
    });
    const rows = events.map(parseCallEvent).flatMap((p) => (p.type === "violation" && Date.parse(p.row.occurred_at) >= since - OLD_MS ? [p.row] : []))
      .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
    let saved = 0;
    if (rows.length) {
      const inbox = () => svc.from("samsara_inbox"), numbers = [...new Set(rows.map((r) => r.truck_number).filter(Boolean))];
      const [known, waiting, trucks] = await Promise.all([
        inbox().select("trip_keys").overlaps("trip_keys", rows.map((r) => r.dedup_key)),
        inbox().select("id, kind, truck_number, driver_id, occurred_at, times, trip_keys, raw").eq("status", "new").in("kind", CALL_KINDS).in("truck_number", numbers),
        svc.from("vehicles").select("id, truck_number, assigned_driver_id").in("truck_number", numbers),
      ]);
      for (const r of [known, waiting, trucks]) check(r.error, "read");
      const drivers = await svc.from("drivers").select("id, name").in("id", [...new Set(trucks.data!.map((t: any) => t.assigned_driver_id).filter(Boolean))]);
      check(drivers.error, "driver lookup");
      const done = new Set(known.data!.flatMap((k: any) => k.trip_keys)), open: any[] = waiting.data!;
      for (const row of rows) {
        const truck = trucks.data!.find((t: any) => t.truck_number === row.truck_number);
        if (!truck || done.has(row.dedup_key)) continue;
        done.add(row.dedup_key);
        const driver = drivers.data!.find((d: any) => d.id === truck.assigned_driver_id), driver_id = driver?.id ?? null;
        const clipOf = { at: row.occurred_at, url: row.incident_url, place: row.place };
        // Another driver on the truck means another card: nobody is called about someone else.
        const same = open.find((o) => o.kind === row.kind && o.truck_number === row.truck_number && (o.driver_id ?? null) === driver_id);
        if (same) {
          const last = Date.parse(row.occurred_at) >= Date.parse(same.occurred_at);
          const patch = { times: same.times + 1, trip_keys: [...same.trip_keys, row.dedup_key], raw: { clips: [...(same.raw?.clips ?? []), clipOf].slice(-CLIPS_MAX) },
            ...(last ? { occurred_at: row.occurred_at, place: row.place, incident_url: row.incident_url } : {}) };
          const { data, error } = await inbox().update(patch).eq("id", same.id).eq("status", "new").select("id");
          check(error, "inbox update");
          if (data?.length) { Object.assign(same, patch); saved++; continue; }
          open.splice(open.indexOf(same), 1);          // somebody handled it this very moment
        }
        const fresh = { ...row, vehicle_id: truck.id, driver_id, driver_name: driver?.name ?? null, times: 1, trip_keys: [row.dedup_key], raw: { clips: [clipOf] } };
        const { data, error } = await inbox().upsert(fresh, { onConflict: "dedup_key", ignoreDuplicates: true }).select("id");
        check(error, "inbox insert");
        if (data?.length) { open.push({ ...fresh, id: data[0].id }); saved++; }
      }
    }
    await note({ calls_polled_to: started.toISOString(), calls_error: null });
    return saved;
  } catch (e) {
    console.error("samsara-poll calls:", (e as Error).message);
    await note({ calls_error: e instanceof SamsaraError ? e.message : "FleetGuard could not save the drowsy, phone and seat belt alerts." });
    return null;
  }
}

/** Each truck's week for Weekly coaching. Never throws: returns how many rows were saved, or null when it was not time yet or failed. */
async function saveWeeks(token: string, last: string | null, started: Date): Promise<number | null> {
  if (last && started.getTime() - Date.parse(last) < WEEKS_EVERY) return null;
  const note = (row: Record<string, unknown>) => svc.from("samsara_config").update(row).eq("id", 1);
  try {
    const starts = weekStarts(started);
    const [have, trucks, names] = await Promise.all([
      svc.from("coach_weeks").select("week_start, final").in("week_start", starts).eq("final", true),
      svc.from("vehicles").select("id, truck_number"),
      readAll(token, "/fleet/vehicles", "Read Vehicles", { limit: "512" }),
    ]);
    for (const r of [have, trucks]) check(r.error, "read");
    const byId = new Map<string, string>(names.map((v) => [String(v.id), String(v.name ?? "")])), finished = new Set(have.data!.map((h: any) => h.week_start));
    let saved = 0;
    for (const week_start of starts.filter((s) => !finished.has(s))) {
      const end = chicagoMidnight(addDays(week_start, 7)), to = Math.min(Date.parse(end), started.getTime());
      const list = await readAll(token, "/safety-scores/vehicles", "Read Safety Events & Scores", { startTime: chicagoMidnight(week_start), endTime: new Date(to).toISOString() });
      const rows = list.map((v) => parseWeek(v, byId)).flatMap((w) => {
        const truck = w && trucks.data!.find((t: any) => t.truck_number === w.truck_number);
        return truck ? [{ ...w, vehicle_id: truck.id, week_start, final: started.getTime() >= Date.parse(end) + WEEK_SETTLES, read_at: started.toISOString() }] : [];
      });
      if (rows.length) check((await svc.from("coach_weeks").upsert(rows, { onConflict: "vehicle_id,week_start" })).error, "weeks save");
      saved += rows.length;
    }
    await note({ weeks_read_at: started.toISOString(), weeks_error: null });
    return saved;
  } catch (e) {
    console.error("samsara-poll weeks:", (e as Error).message);
    await note({ weeks_error: e instanceof SamsaraError ? e.message : "FleetGuard could not save the weekly numbers." });
    return null;
  }
}

type Stop = { row: Violation; raw: unknown };
async function store(stops: Stop[], trips: SpeedingTrip[]): Promise<{ added: number; joined: number; unknown: string | null }> {
  const out = { added: 0, joined: 0, unknown: null as string | null };
  if (!stops.length && !trips.length) return out;
  const inbox = () => svc.from("samsara_inbox");
  const numbers = [...new Set([...stops, ...trips].map((f) => f.row.truck_number).filter(Boolean))];
  const [known, counted, waiting, trucks] = await Promise.all([
    inbox().select("dedup_key").in("dedup_key", stops.map((s) => s.row.dedup_key)),
    inbox().select("trip_keys").overlaps("trip_keys", trips.map((t) => t.row.dedup_key)),
    inbox().select("id, truck_number, occurred_at, over_mph, times, trip_keys, raw").eq("kind", "speeding").eq("status", "new").in("truck_number", numbers),
    svc.from("vehicles").select("id, truck_number, assigned_driver_id").in("truck_number", numbers),
  ]);
  for (const r of [known, counted, waiting, trucks]) check(r.error, "read");
  const drivers = await svc.from("drivers").select("id, name").in("id", [...new Set(trucks.data!.map((t: any) => t.assigned_driver_id).filter(Boolean))]);
  check(drivers.error, "driver lookup");

  // Samsara has no drivers, only trucks: the driver is whoever FleetGuard has on the truck now.
  const owner = (number: string | null) => {
    const truck = trucks.data!.find((t: any) => t.truck_number === number);
    if (!truck) { out.unknown = number; return null; }
    const driver = drivers.data!.find((d: any) => d.id === truck.assigned_driver_id);
    return { vehicle_id: truck.id, driver_id: driver?.id ?? null, driver_name: driver?.name ?? null };
  };
  const add = async (row: Record<string, unknown>) => {
    const { data, error } = await inbox().upsert(row, { onConflict: "dedup_key", ignoreDuplicates: true }).select("id");
    check(error, "inbox insert");
    if (data?.length) out.added++;
    return data?.[0]?.id ?? null;
  };

  const have = new Set(known.data!.map((k: any) => k.dedup_key));
  for (const { row, raw } of stops) {
    const who = have.has(row.dedup_key) ? null : owner(row.truck_number);
    if (who) await add({ ...row, ...who, raw });
  }

  const done = new Set(counted.data!.flatMap((c: any) => c.trip_keys));
  const open: any[] = waiting.data!;
  for (const { row, times, raw } of trips) {
    if (done.has(row.dedup_key)) continue;
    const who = owner(row.truck_number);
    if (!who) continue;
    // One waiting alert per truck and day. Once it is handled, the next trip starts a new one.
    const same = open.find((o) => o.truck_number === row.truck_number && chicagoDate(o.occurred_at) === chicagoDate(row.occurred_at));
    if (same) {
      const { occurred_at, speed_mph, limit_mph, over_mph, place, incident_url } = row;
      const patch = {
        times: same.times + times, trip_keys: [...same.trip_keys, row.dedup_key], raw: { trips: [...(same.raw?.trips ?? []), raw] },
        ...(over_mph! > same.over_mph ? { occurred_at, speed_mph, limit_mph, over_mph, place, incident_url } : {}),
      };
      const { data, error } = await inbox().update(patch).eq("id", same.id).eq("status", "new").select("id");
      check(error, "inbox update");
      if (data?.length) { Object.assign(same, patch); out.joined++; continue; }
      open.splice(open.indexOf(same), 1);          // somebody handled it this very moment
    }
    const fresh = { ...row, ...who, times, trip_keys: [row.dedup_key], raw: { trips: [raw] } };
    const id = await add(fresh);
    if (id) open.push({ ...fresh, id });
  }
  return out;
}

/** Sends what an admin switched to automatic, one driver after another. Never throws. */
async function autoSend(on: Record<string, any>, lastNote: string | null, started: Date): Promise<number> {
  const kinds = TEXT_KINDS.filter((k) => on?.[k]?.since);
  const setNote = async (note: string | null) => { if (note !== lastNote) await svc.from("samsara_config").update({ auto_note: note }).eq("id", 1); };
  try {
    if (!kinds.length) { await setNote(null); return 0; }
    const since = (h: number) => new Date(started.getTime() - h * HOUR).toISOString();
    const [waiting, recent, words] = await Promise.all([
      svc.from("samsara_inbox").select("*").eq("status", "new").in("kind", kinds).gte("occurred_at", since(24)).order("occurred_at", { ascending: true }),
      svc.from("samsara_inbox").select("id, kind, driver_id, occurred_at, status, auto, handled_at, parts_sent").in("status", ["sending", "sent", "failed"]).gte("handled_at", since(48)),
      svc.from("safety_text_templates").select("kind, parts, approved_at"),
    ]);
    for (const r of [waiting, recent, words]) check(r.error, "automatic texts");
    const ids = (key: string) => [...new Set(waiting.data!.map((w: any) => w[key]).filter(Boolean))];
    const [trucks, phones, away] = await Promise.all([
      svc.from("vehicles").select("id, assigned_driver_id, shop_since").in("id", ids("vehicle_id")),
      svc.from("driver_phones").select("driver_id, phone_number, sms_hold").in("driver_id", ids("driver_id")),
      svc.from("drivers").select("id").in("id", ids("driver_id")).eq("on_vacation", true),
    ]);
    for (const r of [trucks, phones, away]) check(r.error, "automatic texts");
    const reachable = (id: string) => phones.data!.some((p: any) => p.driver_id === id && p.phone_number && !p.sms_hold) && !away.data!.some((d: any) => d.id === id);
    // Only what can go out as it is; the rest stays in the box for an admin.
    const text = new Map<string, string[]>();
    for (const w of waiting.data!) {
      const t = words.data!.find((x: any) => x.kind === w.kind), parts = t?.approved_at && reachable(w.driver_id) ? fillParts(t.parts, w) : null;
      if (parts && !badParts(parts)) text.set(w.id, parts);
    }
    const { send, note } = pickAuto(started, on, waiting.data!.filter((w: any) => text.has(w.id)), recent.data!, trucks.data!);
    await setNote(note);
    if (send.length) bgRun((async () => {
      try {
        for (const w of send) {
          if (Date.now() - started.getTime() > AUTO_BUSY) return;
          // Switched off a moment ago means off.
          const { data: c } = await svc.from("samsara_config").select("auto_on").eq("id", 1).maybeSingle();
          const rule = c?.auto_on?.[w.kind];
          if (!rule) continue;
          const r = await sendAlert(svc, { id: w.id, parts: text.get(w.id), seen: w.occurred_at }, { id: rule.by ?? null, email: "automatic", auto: true });
          if (!r.ok) { console.error("samsara-poll auto:", r.error); if (r.status === 500) return; continue; }
          if (!await r.work) return;                 // the bot has a problem: do not try it on the next driver
        }
      } catch (e) { console.error("samsara-poll auto:", (e as Error).message); }
    })());
    return send.length;
  } catch (e) { console.error("samsara-poll auto:", (e as Error).message); return 0; }
}

serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const { data: cfg, error: cfgErr } = await svc.from("samsara_config")
    .select("poll_key_hash, polled_to, min_over_mph, org_id, miles_read_at, auto_on, auto_note, calls_on, calls_polled_to, weeks_read_at").eq("id", 1).maybeSingle();
  if (cfgErr) { console.error("config read failed:", cfgErr.message); return reply({ error: "Try again" }, 500); }
  const key = req.headers.get("x-poll-key") ?? "";
  if (!cfg?.poll_key_hash || !key || (await sha256Hex(key)) !== cfg.poll_key_hash) return reply({ error: "Unauthorized" }, 401);

  const started = new Date();
  const note = (row: Record<string, unknown>) => svc.from("samsara_config").update({ last_polled_at: started.toISOString(), ...row }).eq("id", 1);
  try {
    const token = (Deno.env.get("SAMSARA_API_TOKEN") ?? "").trim();
    if (!token) throw new SamsaraError("The Samsara key is not saved yet.");
    const since = cfg.polled_to ? new Date(cfg.polled_to) : started;
    const recent = (r: Violation) => Date.parse(r.occurred_at) >= since.getTime() - OLD_MS;
    // If one list fails, the other is still saved, but the round counts as failed and is repeated.
    const [events, speeding, miles, calls, weeks] = await Promise.allSettled([readStops(token, since, started), readTrips(token, since, started), saveMiles(token, cfg.miles_read_at, started), saveCalls(token, cfg, started), saveWeeks(token, cfg.weeks_read_at, started)]);

    const stops: Stop[] = [], trips: SpeedingTrip[] = [];
    if (events.status === "fulfilled") for (const raw of events.value) {
      const p = parseSafetyEvent(raw);
      if (p.type === "violation" && recent(p.row)) stops.push({ row: p.row, raw });
    }
    if (speeding.status === "fulfilled") for (const t of speeding.value) {
      const p = parseSpeedingTrip(t, cfg);
      if (p && recent(p.row)) trips.push(p);
    }
    const { added, joined, unknown } = await store(stops, trips);
    const failed = [events, speeding].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (failed) throw failed.reason;
    // Only a complete round moves the start of the next one.
    await note({ polled_to: started.toISOString(), last_poll_error: null, ...(unknown ? { last_unknown_truck: unknown } : {}) });
    const texting = await autoSend(cfg.auto_on, cfg.auto_note, started);
    return reply({ ok: true, stops: stops.length, trips: trips.length, added, joined, miles: miles.status === "fulfilled" ? miles.value : null, calls: calls.status === "fulfilled" ? calls.value : null, weeks: weeks.status === "fulfilled" ? weeks.value : null, texting });
  } catch (e) {
    const msg = e instanceof SamsaraError ? e.message : "FleetGuard could not save the alerts.";
    console.error("samsara-poll:", (e as Error).message);
    await note({ last_poll_error: msg });
    return reply({ ok: false, error: msg });
  }
});
