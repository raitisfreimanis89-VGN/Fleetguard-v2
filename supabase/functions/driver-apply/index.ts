// driver-apply - PUBLIC. Recruiting form on fleetguards.app/vgn/ submits here.
// Saves the full lead to driver_leads (service role) and texts a short heads-up
// to recruiting (Ray's line, same as the old page) via the gvoice bot IN THE
// BACKGROUND, so the driver gets an instant "Sent". The driver's recruiter
// preference (Either/Ray/Carl) is stored and included in the text; routing itself
// always goes to Ray's line. Optionally links the lead to its anonymous visit
// session (opaque id) and marks that session submitted with pre-submit active time.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const E164 = /^\+[1-9]\d{7,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizePhone(raw) {
  if (!raw) return null;
  let p = String(raw).trim().replace(/[()\s.\-]/g, "");
  if (/^\d{10}$/.test(p)) p = "+1" + p;
  else if (/^1\d{10}$/.test(p)) p = "+" + p;
  else if (!p.startsWith("+")) p = "+" + p;
  return E164.test(p) ? p : null;
}

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY    = Deno.env.get("SERVICE_ROLE_KEY");
const GV_SERVICE_URL = Deno.env.get("GV_SERVICE_URL");
const GV_SECRET      = Deno.env.get("GV_SERVICE_SECRET");
const RECRUIT_PHONE  = Deno.env.get("RECRUIT_LEAD_PHONE") ?? "+17082328523"; // Ray - the one recruiting line

const svc = createClient(SUPABASE_URL, SERVICE_KEY);
const clip = (v, n) => (v == null ? "" : String(v)).trim().slice(0, n);
const SIX_HOURS = 6 * 60 * 60 * 1000;

function normalizeRecruiter(raw) {
  const r = clip(raw, 20).toLowerCase();
  if (r === "ray") return "Ray";
  if (r === "carl") return "Carl";
  return "Either";
}
function normalizeProgram(raw) {
  const p = clip(raw, 40);
  const known = ["Rental", "Lease-purchase", "Owner-operator", "Not sure yet"];
  const hit = known.find((k) => k.toLowerCase() === p.toLowerCase());
  return hit ?? (p ? p : "");
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b = {};
  try { b = await req.json(); } catch { return json({ error: "Bad request" }, 400); }

  if (clip(b.company, 100)) return json({ ok: true }); // honeypot

  const full_name = clip(b.full_name, 120);
  const phoneRaw  = clip(b.phone, 40);
  const phone     = normalizePhone(phoneRaw);
  const cdl_experience = clip(b.cdl_experience, 60);
  const sap       = clip(b.sap, 60);
  const best_time = clip(b.best_time, 160);
  const recruiter = normalizeRecruiter(b.recruiter);
  const program   = normalizeProgram(b.program);
  const utm_source = clip(b.utm_source, 60);
  const consent   = b.consent === true || b.consent === "true" || b.consent === "on";
  const sidRaw    = clip(b.session_id, 40);
  const session_id = UUID.test(sidRaw) ? sidRaw : null;
  const preMs     = Math.max(0, Math.min(Number(b.active_ms) || 0, SIX_HOURS));
  // One form fill = one key. The page keeps it across retries and makes a new one
  // only after a confirmed save. Optional: old cached pages send none.
  const keyRaw    = clip(b.submission_key, 40);
  const submission_key = UUID.test(keyRaw) ? keyRaw.toLowerCase() : null;
  // Meta click/browser IDs from the page (cookies the Meta Pixel sets, or the ad
  // link's fbclid). Strict formats; anything else is dropped. Stored only: the CRM
  // shares them with Meta only after VGN turns website sharing on.
  const fbcRaw    = clip(b.fbc, 300);
  const fbpRaw    = clip(b.fbp, 120);
  const fbc       = /^fb\.[0-2]\.\d{10,14}\.[A-Za-z0-9_.-]{1,255}$/.test(fbcRaw) ? fbcRaw : null;
  const fbp       = /^fb\.[0-2]\.\d{10,14}\.\d{1,20}$/.test(fbpRaw) ? fbpRaw : null;
  // Test mode for CRM checks: needs the CRM_TEST_KEY secret in a header, so the
  // public cannot use it. The lead is saved with test=true and Ray is NOT texted.
  const TEST_KEY  = Deno.env.get("CRM_TEST_KEY") ?? "";
  const isTest    = TEST_KEY.length >= 24 && req.headers.get("x-crm-test-key") === TEST_KEY;

  if (!full_name || !phone) return json({ error: "Please enter your name and a valid phone number." }, 400);
  if (!consent) return json({ error: "Please check the consent box so we can contact you." }, 400);

  // A retry of the same submission (lost reply, double tap) gets the original
  // lead back: no second row, no second text to Ray.
  if (submission_key) {
    const { data: prior } = await svc.from("driver_leads").select("id").eq("submission_key", submission_key).maybeSingle();
    if (prior) return json({ ok: true });
  }

  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { count } = await svc.from("driver_leads")
    .select("id", { count: "exact", head: true })
    .eq("phone", phone).gte("created_at", since);
  if ((count ?? 0) >= 3) return json({ ok: true }); // silent rate limit

  const { data: lead, error: insErr } = await svc.from("driver_leads").insert({
    full_name, phone, cdl_experience, sap, best_time, consent,
    recruiter, program,
    source: clip(b.source, 60) || "vgn-jobs",
    utm_source: utm_source || null,
    session_id,
    submission_key,
    fbc,
    fbp,
    test: isTest,
    ua: clip(req.headers.get("user-agent"), 200),
  }).select("id").single();
  // Two copies of one submission arriving at the same moment: the database's
  // unique key lets exactly one in; the other is the same lead, already saved.
  if (insErr && insErr.code === "23505" && submission_key) return json({ ok: true });
  if (insErr) return json({ error: "Could not save right now - please call instead." }, 500);

  // Test submissions stop here: saved (and filed into the CRM), nobody texted.
  if (isTest) return json({ ok: true, test: true });

  // Link the anonymous visit session to this confirmed save (no PII crosses over).
  if (session_id) {
    try { await svc.rpc("va_session_mark_submitted", { p_session: session_id, p_pre_active_ms: preMs }); } catch (_) { /* never fail the lead over analytics */ }
  }

  // Always text Ray's line (same as the old page). The driver's recruiter
  // preference is stored on the lead and noted in the text for the handoff.
  const bits = [];
  if (program) bits.push(program);
  bits.push("prefers " + (recruiter === "Either" ? "either" : recruiter));
  if (cdl_experience) bits.push(cdl_experience);
  const msg = clip(`New driver lead: ${full_name}, ${phoneRaw} - ${bits.join(", ")}. Full details in Leads.`, 150);

  const notify = (async () => {
    const gv = await fetch(`${GV_SERVICE_URL}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": GV_SECRET },
      body: JSON.stringify({ to: RECRUIT_PHONE, body: msg }),
      signal: AbortSignal.timeout(60000),
    }).catch((e) => ({ ok: false, statusText: String(e) }));
    await svc.from("driver_leads").update({ sms_status: gv.ok ? "sent" : "failed" }).eq("id", lead.id);
  })();
  const wu = globalThis.EdgeRuntime && globalThis.EdgeRuntime.waitUntil;
  if (typeof wu === "function") wu(notify); else notify.catch(() => {});

  return json({ ok: true });
});
