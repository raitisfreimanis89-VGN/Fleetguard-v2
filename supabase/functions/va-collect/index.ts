// va-collect - PUBLIC first-party visit analytics ingest for fleetguards.app/vgn/.
// Cookieless, aggregate-only. Stores NO names/phones/form values - only an opaque
// client session_id, allowlisted attribution, foreground active-time and interaction
// event types. Bot-filtered. verify_jwt=false (public page beacon).
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY  = Deno.env.get("SERVICE_ROLE_KEY");
const svc = createClient(SUPABASE_URL, SERVICE_KEY);

const clip = (v, n) => { const s = (v == null ? "" : String(v)).trim(); return s ? s.slice(0, n) : null; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOT = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|pinterest|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python-requests|axios|go-http|Claude\//i;
const ALLOWED_EVENTS = new Set([
  "statement_open", "faq_open", "program_cta", "callback_cta", "form_start",
  "submit_attempt", "submit_success", "submit_fail",
  "call_click", "text_click", "intelliapp_click", "video_click",
]);
const SIX_HOURS = 6 * 60 * 60 * 1000;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b = {};
  try { b = await req.json(); } catch { return json({ error: "Bad request" }, 400); }

  const sid = clip(b.session_id, 40);
  if (!sid || !UUID.test(sid)) return json({ error: "bad session" }, 400);

  const ua = clip(req.headers.get("user-agent"), 200);
  const is_bot = ua ? BOT.test(ua) : false;
  const active_ms = Math.max(0, Math.min(Number(b.active_ms) || 0, SIX_HOURS));

  // Upsert the session. Attribution is applied only on first insert; later calls
  // (heartbeats) just bump last_seen and take the greatest active_ms (RPC).
  await svc.rpc("va_session_upsert", {
    p_session: sid,
    p_path: clip(b.path, 120),
    p_source: clip(b.source, 40),
    p_utm_source: clip(b.utm_source, 80),
    p_utm_medium: clip(b.utm_medium, 80),
    p_utm_campaign: clip(b.utm_campaign, 120),
    p_utm_content: clip(b.utm_content, 120),
    p_utm_term: clip(b.utm_term, 120),
    p_posting_city: clip(b.posting_city, 80),
    p_creative_id: clip(b.creative_id, 120),
    p_referrer_host: clip(b.referrer_host, 120),
    p_device: clip(b.device, 16),
    p_ua: ua,
    p_is_bot: is_bot,
    p_active_ms: active_ms,
  });

  // Interaction events (batched). Only allowlisted types; detail is a short label.
  if (Array.isArray(b.events) && b.events.length) {
    const rows = b.events.slice(0, 40)
      .map((e) => ({ session_id: sid, type: clip(e && e.type, 40), detail: clip(e && e.detail, 80) }))
      .filter((e) => e.type && ALLOWED_EVENTS.has(e.type));
    if (rows.length) await svc.from("va_events").insert(rows);
  }

  return json({ ok: true });
});
