// driver-otp-request — driver enters their cell number on the portal; we text
// a one-time code IF the number is on file. Always responds generically
// (never reveals whether a number exists). Deploy with --no-verify-jwt.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { preflight, json, normalizePhone, sha256Hex, sixDigitCode, bgRun } from "../_shared/common.ts";

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY    = Deno.env.get("SERVICE_ROLE_KEY")!;
const GV_SERVICE_URL = Deno.env.get("GV_SERVICE_URL")!;
const GV_SECRET      = Deno.env.get("GV_SERVICE_SECRET")!;

const sb = createClient(SUPABASE_URL, SERVICE_KEY);

// Anyone can call this function, so the texts it sends are limited. Hours and days
// are rolling. Every saved code counts, also one the SMS bot then failed to send.
const WAIT_MS          = 30_000;
const HOUR_MS          = 60 * 60_000;
const DAY_MS           = 24 * HOUR_MS;
const MAX_PER_HOUR     = 5;   // one number
const MAX_PER_DAY      = 10;  // one number
const MAX_ALL_PER_HOUR = 30;  // all numbers together

/**
 * Why no code may be texted now, or "" when one may. With ownId, the row just
 * saved for this request, only rows from before it count: of several requests
 * at the same moment the earliest one goes through.
 */
async function whyNot(phone: string, ownId?: string): Promise<string> {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const [mine, all] = await Promise.all([
    sb.from("driver_otp_codes").select("id, created_at")
      .eq("phone", phone).gte("created_at", ago(DAY_MS))
      .order("created_at", { ascending: false }).order("id", { ascending: false }),
    sb.from("driver_otp_codes").select("id")
      .gte("created_at", ago(HOUR_MS))
      .order("created_at", { ascending: true }).order("id", { ascending: true })
      .limit(MAX_ALL_PER_HOUR),
  ]);
  if (mine.error || all.error || !mine.data || !all.data) return "could not count earlier codes";

  let before = mine.data;
  if (ownId) {
    const own = before.findIndex((r) => r.id === ownId);
    if (own < 0) return "could not count earlier codes";
    before = before.slice(own + 1);
  }
  const within = (ms: number) => before.filter((r) => Date.parse(r.created_at) >= Date.now() - ms).length;
  if (within(WAIT_MS) > 0) return "30 second wait";
  if (within(HOUR_MS) >= MAX_PER_HOUR) return "hourly limit for one number";
  if (before.length >= MAX_PER_DAY) return "daily limit for one number";

  const room = ownId ? all.data.some((r) => r.id === ownId) : all.data.length < MAX_ALL_PER_HOUR;
  return room ? "" : "hourly limit for all numbers";
}

serve(async (req) => {
  const pf = preflight(req); if (pf) return pf;
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* ignore */ }

  const phone = normalizePhone(String(body.phone ?? ""));
  // Generic success response — used for every branch so callers can't enumerate.
  const generic = json({ ok: true });
  if (!phone) return generic;

  try {
    // 1. Must correspond to a driver on file, and not be on SMS hold.
    const { data: ph } = await sb
      .from("driver_phones")
      .select("phone_number, sms_hold")
      .eq("phone_number", phone)
      .maybeSingle();
    if (!ph || ph.sms_hold) return generic;

    // 2. Limits. A refused request saves nothing: sign-in only accepts the newest
    // code, so an extra row would break the code the driver already has.
    // The log never holds the phone number.
    const refused = (why: string) => { console.warn(`driver-otp-request: nothing sent: ${why}`); return generic; };
    const early = await whyNot(phone);
    if (early) return refused(early);

    // 3. Generate + store hashed code (5-min TTL). Not saved = not texted, because
    // a code without a row can never work.
    const code = sixDigitCode();
    const code_hash = await sha256Hex(`${phone.toLowerCase()}:${code}`);
    const expires_at = new Date(Date.now() + 5 * 60_000).toISOString();
    const { data: row, error: rowErr } = await sb.from("driver_otp_codes")
      .insert({ phone, code_hash, expires_at }).select("id").single();
    if (rowErr || !row) return refused("could not save the code");

    // Check again now that the row is there, for requests that came in together.
    const late = await whyNot(phone, row.id);
    if (late) {
      const { error: delErr } = await sb.from("driver_otp_codes").delete().eq("id", row.id);
      return refused(delErr ? `${late} (its row could not be removed)` : late);
    }

    // 4. Fire the GV send in the background — respond to the portal immediately
    // so the code-entry screen appears without waiting ~25s for the SMS to send.
    const smsBody = `FleetGuard code: ${code}\nExpires in 5 min. Do not share.`;
    bgRun(fetch(`${GV_SERVICE_URL}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": GV_SECRET },
      body: JSON.stringify({ to: phone, body: smsBody }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {}));
  } catch (_e) {
    /* swallow all errors — response stays generic */
  }
  return generic;
});
