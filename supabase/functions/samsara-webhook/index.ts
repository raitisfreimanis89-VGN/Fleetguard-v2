// samsara-webhook — receives violations from Samsara and puts them in
// samsara_inbox, where an admin decides (samsara-inbox). It never sends a text.
//
// Samsara proves itself with the custom header X-FleetGuard-Key. Only the key's
// SHA-256 is stored (samsara_config). Samsara's own signature cannot be used:
// the account's login is not allowed to see the webhook's secret.
// Until a key has been created every call is refused.
// Deploy with --no-verify-jwt.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sha256Hex } from "../_shared/common.ts";
import { parseSamsara } from "../_shared/samsara.ts";

const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SERVICE_ROLE_KEY")!);
const MAX_BODY = 512_000;

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  const { data: cfg, error: cfgErr } = await svc.from("samsara_config")
    .select("key_hash, min_over_mph, alert_kinds").eq("id", 1).maybeSingle();
  if (cfgErr) { console.error("config read failed:", cfgErr.message); return reply({ error: "Try again" }, 500); }
  const key = req.headers.get("x-fleetguard-key") ?? "";
  if (!cfg?.key_hash || !key || (await sha256Hex(key)) !== cfg.key_hash) return reply({ error: "Unauthorized" }, 401);

  const text = await req.text();
  if (text.length > MAX_BODY) return reply({ error: "Too large" }, 413);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return reply({ error: "Bad request" }, 400); }

  const parsed = parseSamsara(body, { min_over_mph: cfg.min_over_mph, alert_kinds: cfg.alert_kinds ?? {} });
  const eventType = String((body as { eventType?: unknown })?.eventType ?? "").slice(0, 60);
  await svc.from("samsara_config").update({ last_received_at: new Date().toISOString(), last_event_type: eventType }).eq("id", 1);
  if (parsed.type !== "violation") return reply({ ok: true, stored: false });

  // Samsara has no drivers, only trucks: the driver is whoever FleetGuard has on the truck now.
  let vehicle_id: string | null = null, driver_id: string | null = null, driver_name: string | null = null;
  if (parsed.row.truck_number) {
    const { data: v, error } = await svc.from("vehicles")
      .select("id, assigned_driver_id").eq("truck_number", parsed.row.truck_number).limit(1).maybeSingle();
    if (error) { console.error("truck lookup failed:", error.message); return reply({ error: "Try again" }, 500); }
    // The webhook covers the whole Samsara account. A truck that is not in
    // FleetGuard is not ours to keep: only its number is noted, for the setup panel.
    if (!v) {
      await svc.from("samsara_config").update({ last_unknown_truck: parsed.row.truck_number }).eq("id", 1);
      return reply({ ok: true, stored: false });
    }
    vehicle_id = v.id;
    driver_id = v.assigned_driver_id ?? null;
    if (driver_id) {
      const { data: d } = await svc.from("drivers").select("name").eq("id", driver_id).maybeSingle();
      driver_name = d?.name ?? null;
    }
  }

  // A repeat of the same violation is dropped by dedup_key. Any other failure
  // answers 500, so Samsara tries again.
  const { error } = await svc.from("samsara_inbox")
    .upsert({ ...parsed.row, vehicle_id, driver_id, driver_name, raw: body }, { onConflict: "dedup_key", ignoreDuplicates: true });
  if (error) { console.error("inbox insert failed:", error.message); return reply({ error: "Try again" }, 500); }
  return reply({ ok: true, stored: true });
});
