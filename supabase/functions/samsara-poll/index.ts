// samsara-poll — asks Samsara for new violations and puts them in samsara_inbox,
// where an admin decides (samsara-inbox). It never sends a text.
//
// pg_cron calls it every 5 minutes (migration 035) with the header x-poll-key;
// only that key's SHA-256 is stored where this function reads it.
// SAMSARA_API_TOKEN is a read-only Samsara token limited to VGN's trucks.
// Deploy with --no-verify-jwt.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sha256Hex } from "../_shared/common.ts";
import { EVENT_LABELS, parseSafetyEvent, type Violation } from "../_shared/samsara.ts";

const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SERVICE_ROLE_KEY")!);
const FEED = "https://api.samsara.com/safety-events/stream";
const OVERLAP_MS = 60 * 60_000;        // look an hour further back each time: late events are not missed
const OLD_MS = 24 * 60 * 60_000;       // an old event that was only edited in Samsara is not a new violation
const MAX_PAGES = 40;

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const check = (error: { message: string } | null, what: string) => { if (error) throw new Error(`${what}: ${error.message}`); };

/** Plain words for the setup panel. The token itself is never written anywhere. */
class SamsaraError extends Error {}
function refusal(status: number): string {
  if (status === 401) return "Samsara did not accept the key.";
  if (status === 403) return "The Samsara key may not read safety events. It needs the permission Read Safety Events & Scores.";
  return `Samsara answered with an error (HTTP ${status}).`;
}

async function readFeed(token: string, from: Date, to: Date): Promise<unknown[]> {
  const events: unknown[] = [];
  let after = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({
      startTime: from.toISOString(), endTime: to.toISOString(), queryByTimeField: "updatedAtTime",
      behaviorLabels: EVENT_LABELS.join(","), includeAsset: "true",
    });
    if (after) q.set("after", after);
    let res: Response;
    try { res = await fetch(`${FEED}?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }); }
    catch { throw new SamsaraError("Samsara did not answer."); }
    if (!res.ok) { console.error("samsara feed:", res.status, (await res.text()).slice(0, 300)); throw new SamsaraError(refusal(res.status)); }
    const body = await res.json();
    if (Array.isArray(body?.data)) events.push(...body.data);
    if (!body?.pagination?.hasNextPage || !body.pagination.endCursor) return events;
    after = body.pagination.endCursor;
  }
  throw new SamsaraError("Samsara sent more events than FleetGuard can read at once.");
}

async function store(found: { row: Violation; raw: unknown }[]): Promise<{ added: number; unknown: string | null }> {
  if (!found.length) return { added: 0, unknown: null };
  const { data: known, error: e1 } = await svc.from("samsara_inbox")
    .select("dedup_key, status, over_mph").in("dedup_key", found.map((f) => f.row.dedup_key));
  check(e1, "inbox read");
  const { data: trucks, error: e2 } = await svc.from("vehicles")
    .select("id, truck_number, assigned_driver_id").in("truck_number", [...new Set(found.map((f) => f.row.truck_number).filter(Boolean))]);
  check(e2, "truck lookup");
  const { data: drivers, error: e3 } = await svc.from("drivers")
    .select("id, name").in("id", [...new Set(trucks!.map((t: any) => t.assigned_driver_id).filter(Boolean))]);
  check(e3, "driver lookup");

  let added = 0, unknown: string | null = null;
  for (const { row, raw } of found) {
    const old = known!.find((k: any) => k.dedup_key === row.dedup_key);
    if (old) {
      // Samsara can raise the top speed while the truck is still speeding.
      if (old.status === "new" && (row.over_mph ?? 0) > (old.over_mph ?? 0)) {
        const { speed_mph, limit_mph, over_mph, place } = row;
        const { error } = await svc.from("samsara_inbox").update({ speed_mph, limit_mph, over_mph, place, raw })
          .eq("dedup_key", row.dedup_key).eq("status", "new");
        check(error, "inbox update");
      }
      continue;
    }
    // Samsara has no drivers, only trucks: the driver is whoever FleetGuard has on the truck now.
    const truck = trucks!.find((t: any) => t.truck_number === row.truck_number);
    if (!truck) { unknown = row.truck_number; continue; }
    const driver = drivers!.find((d: any) => d.id === truck.assigned_driver_id);
    const { error } = await svc.from("samsara_inbox").upsert(
      { ...row, vehicle_id: truck.id, driver_id: driver?.id ?? null, driver_name: driver?.name ?? null, raw },
      { onConflict: "dedup_key", ignoreDuplicates: true },
    );
    check(error, "inbox insert");
    added++;
  }
  return { added, unknown };
}

serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const { data: cfg, error: cfgErr } = await svc.from("samsara_config")
    .select("poll_key_hash, polled_to, min_over_mph").eq("id", 1).maybeSingle();
  if (cfgErr) { console.error("config read failed:", cfgErr.message); return reply({ error: "Try again" }, 500); }
  const key = req.headers.get("x-poll-key") ?? "";
  if (!cfg?.poll_key_hash || !key || (await sha256Hex(key)) !== cfg.poll_key_hash) return reply({ error: "Unauthorized" }, 401);

  const started = new Date();
  const note = (row: Record<string, unknown>) => svc.from("samsara_config").update({ last_polled_at: started.toISOString(), ...row }).eq("id", 1);
  try {
    const token = (Deno.env.get("SAMSARA_API_TOKEN") ?? "").trim();
    if (!token) throw new SamsaraError("The Samsara key is not saved yet.");
    const since = cfg.polled_to ? new Date(cfg.polled_to) : started;
    const events = await readFeed(token, new Date(since.getTime() - OVERLAP_MS), started);
    const found: { row: Violation; raw: unknown }[] = [];
    let noSpeed = 0;
    for (const raw of events) {
      const p = parseSafetyEvent(raw, cfg);
      if (p.type === "violation") {
        if (Date.parse(p.row.occurred_at) >= since.getTime() - OLD_MS) found.push({ row: p.row, raw });
      } else if (p.type === "ignored" && p.reason === "speeding without a speed") noSpeed++;
    }
    const { added, unknown } = await store(found);
    // Only a complete round moves the start of the next one.
    await note({ polled_to: started.toISOString(), last_poll_error: null, ...(unknown ? { last_unknown_truck: unknown } : {}) });
    return reply({ ok: true, events: events.length, violations: found.length, added, noSpeed });
  } catch (e) {
    const msg = e instanceof SamsaraError ? e.message : "FleetGuard could not save the alerts.";
    console.error("samsara-poll:", (e as Error).message);
    await note({ last_poll_error: msg });
    return reply({ ok: false, error: msg });
  }
});
