// driver-send-link - ADMIN-INITIATED ONLY. A logged-in admin (dispatcher app)
// texts a driver the pre-trip portal link. Verifies the caller's Supabase JWT is
// an admin, sends via gvoice, and writes an audit row. Deploy with --no-verify-jwt.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { preflight, json, maskPhone, notifyDispatcher, wantsCopy, bgRun } from "../_shared/common.ts";

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY    = Deno.env.get("SERVICE_ROLE_KEY")!;
const ANON_KEY       = Deno.env.get("SUPABASE_ANON_KEY")!;
const GV_SERVICE_URL = Deno.env.get("GV_SERVICE_URL")!;
const GV_SECRET      = Deno.env.get("GV_SERVICE_SECRET")!;
const PORTAL_BASE    = Deno.env.get("PORTAL_BASE_URL") ?? "https://fleetguards.app/driver";

const svc = createClient(SUPABASE_URL, SERVICE_KEY);

// One link per driver in this window, whoever presses the button.
const REPEAT_MS = 5 * 60_000;
// How long the background send may take. The bot needs ~25 s per text and holds
// 10, so a text at the back of the line can wait a few minutes.
const SEND_MS  = 130_000;
const RETRY_MS = 15_000;

/**
 * Hand one text to the bot. "sending" means nobody knows: the bot stopped
 * answering but keeps what is in its line, so the text may well still go out.
 */
async function deliver(to: string, body: string): Promise<{ status: "sent" | "failed" | "sending"; why: string | null }> {
  const deadline = Date.now() + SEND_MS;
  for (;;) {
    let res: Response;
    try {
      res = await fetch(`${GV_SERVICE_URL}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": GV_SECRET },
        body: JSON.stringify({ to, body }),
        signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1_000)),
      });
    } catch (e) {
      return (e as Error)?.name === "TimeoutError"
        ? { status: "sending", why: "no answer from the SMS bot yet; the text may still go out" }
        : { status: "failed", why: "SMS bot not reachable" };
    }
    if (res.ok) return { status: "sent", why: null };
    // The tunnel gave up waiting, not the bot.
    if (res.status === 504 || res.status === 524) return { status: "sending", why: "no answer from the SMS bot yet; the text may still go out" };
    // Line full: nothing was accepted, so trying again cannot send it twice.
    if (res.status === 503 && deadline - Date.now() > RETRY_MS * 2) { await new Promise((r) => setTimeout(r, RETRY_MS)); continue; }
    return { status: "failed", why: res.status === 503 ? "SMS bot is busy" : `SMS bot refused (HTTP ${res.status})` };
  }
}

serve(async (req) => {
  const pf = preflight(req); if (pf) return pf;
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // --- caller must be an authenticated admin or dispatcher ---
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);

  const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: { user }, error: uErr } = await userClient.auth.getUser();
  if (uErr || !user) return json({ error: "Unauthorized" }, 401);

  const { data: prof } = await svc.from("profiles").select("role").eq("id", user.id).maybeSingle();
  // Admin OR dispatcher may send (governance updated 2026-07-01). sent_by audit still records who.
  if (prof?.role !== "admin" && prof?.role !== "dispatcher") return json({ error: "Unauthorized" }, 403);

  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { /* ignore */ }
  const driverId  = String(b.driverId ?? "");
  const vehicleId = String(b.vehicleId ?? "");
  if (!driverId) return json({ error: "driverId required" }, 400);

  // Driver phone (respect hold).
  const { data: ph } = await svc.from("driver_phones").select("phone_number, sms_hold").eq("driver_id", driverId).maybeSingle();
  if (!ph?.phone_number) return json({ error: "Driver has no phone on file" }, 400);
  if (ph.sms_hold) return json({ error: "Driver's number is on SMS hold" }, 400);

  // Optional vehicle → prefill truck number in the link (page reads ?v=).
  let truck = "";
  if (vehicleId) {
    const { data: v } = await svc.from("vehicles").select("truck_number").eq("id", vehicleId).maybeSingle();
    truck = v?.truck_number ?? "";
  }

  const url = truck ? `${PORTAL_BASE}/${encodeURIComponent(truck)}` : PORTAL_BASE;
  const msg = `FleetGuard pre-trip${truck ? ` for Truck #${truck}` : ""}: tap to start your inspection ${url}`;

  // Audit every send (who/when/driver/vehicle). Written BEFORE the text goes out
  // so a second press sees it. Until Dec 2026 it was written after, and the caller
  // waited ~25 s with nothing on screen: dispatchers pressed again, and on 28 Dec
  // one driver got 10 links while the app said "failed".
  const { data: row, error: rowErr } = await svc.from("link_sends").insert({
    sent_by: user.id,
    sent_by_email: user.email ?? null,
    driver_id: driverId,
    vehicle_id: vehicleId || null,
    phone_masked: maskPhone(ph.phone_number),
    status: "sending",
  }).select("id").single();
  if (rowErr || !row) return json({ ok: false, error: "Could not save the send. Nothing was texted, try again." }, 500);

  const { data: recent } = await svc.from("link_sends")
    .select("id, status, created_at")
    .eq("driver_id", driverId)
    .in("status", ["sending", "sent"])
    .gte("created_at", new Date(Date.now() - REPEAT_MS).toISOString())
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  const first = recent?.[0];
  if (first && first.id !== row.id) {
    await svc.from("link_sends").delete().eq("id", row.id);
    return json({ ok: true, already: true, id: first.id, status: first.status, sentAt: first.created_at, sentTo: maskPhone(ph.phone_number) });
  }

  // Answer now, text in the background. The page follows the row's status.
  bgRun((async () => {
    const r = await deliver(ph.phone_number, msg);
    await svc.from("link_sends").update({ status: r.status, error_message: r.why }).eq("id", row.id);
    if (r.status !== "sent") { console.warn(`driver-send-link: truck ${truck || "-"} ${r.status}: ${r.why}`); return; }

    // Tell the assigned dispatcher a pre-trip link went out, or give them the
    // same text if they asked for copies.
    try {
      if (await wantsCopy(svc, vehicleId || null)) { await notifyDispatcher(svc, vehicleId, msg); return; }
      const { data: dr } = await svc.from("drivers").select("name").eq("id", driverId).maybeSingle();
      await notifyDispatcher(svc, vehicleId || null, `FleetGuard - pre-trip link sent to ${dr?.name ?? "driver"}${truck ? ` (Truck #${truck})` : ""}.`);
    } catch { /* non-fatal */ }
  })());

  return json({ ok: true, id: row.id, status: "sending", sentTo: maskPhone(ph.phone_number) });
});
