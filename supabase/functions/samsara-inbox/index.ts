// samsara-inbox — what an admin does with a Samsara violation. ADMIN ONLY.
// actions: status | new_key | set_kind | send | log_only | called | skip | restore | save_template | set_auto | set_calls
//
// "send" goes out through _shared/samsara-send.ts, on wording an admin approved.
// "set_auto" lets samsara-poll do the same for one kind of violation, without a press.
// "called" is for drowsy, phone and seat belt: an admin talked to the driver. No text exists for them.
// Deploy with --no-verify-jwt (browser-called; auth enforced in-code).
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { preflight, json, sha256Hex, bgRun } from "../_shared/common.ts";
import { badParts, CALL_KINDS, TEXT_KINDS } from "../_shared/samsara.ts";
import { ensureEntry, sendAlert, stillOpen, typedPlace } from "../_shared/samsara-send.ts";

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY       = Deno.env.get("SUPABASE_ANON_KEY")!;

const svc = createClient(SUPABASE_URL, Deno.env.get("SERVICE_ROLE_KEY")!);
const now = () => new Date().toISOString();

async function requireAdmin(req: Request): Promise<{ id: string; email: string | null } | Response> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);
  const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });
  const { data: { user }, error } = await userClient.auth.getUser();
  if (error || !user) return json({ error: "Unauthorized" }, 401);
  const { data: prof } = await svc.from("profiles").select("role, banned_at").eq("id", user.id).maybeSingle();
  if (prof?.role !== "admin" || prof.banned_at) return json({ error: "Admins only" }, 403);
  return { id: user.id, email: user.email ?? null };
}

const fail = (msg: string, status = 400) => json({ ok: false, error: msg }, status);

async function send(b: any, admin: { id: string; email: string | null }): Promise<Response> {
  const r = await sendAlert(svc, b, admin);
  if (!r.ok) return fail(r.error, r.status);
  bgRun(r.work);                        // the answer goes back to the browser first
  return json({ ok: true, sending: r.sending });
}

serve(async (req) => {
  const pf = preflight(req); if (pf) return pf;
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const admin = await requireAdmin(req);
  if (admin instanceof Response) return admin;

  let b: any = {};
  try { b = await req.json(); } catch { /* handled below */ }
  const by = { handled_by: admin.id, handled_by_email: admin.email, handled_at: now() };

  try {
    switch (String(b?.action ?? "")) {
      case "status": {
        const { data: c } = await svc.from("samsara_config").select("*").eq("id", 1).maybeSingle();
        return json({ ok: true, hasKey: !!c?.key_hash, keyCreatedAt: c?.key_created_at ?? null,
          lastReceivedAt: c?.last_received_at ?? null, lastEventType: c?.last_event_type ?? null, unknownTruck: c?.last_unknown_truck ?? null,
          lastPolledAt: c?.last_polled_at ?? null, pollError: c?.last_poll_error ?? null,
          milesAt: c?.miles_read_at ?? null, milesError: c?.miles_error ?? null, autoOn: c?.auto_on ?? {}, autoNote: c?.auto_note ?? null, minOver: c?.min_over_mph ?? 15,
          callsOn: c?.calls_on === true, callsAt: c?.calls_polled_to ?? null, callsError: c?.calls_error ?? null,
          weeksAt: c?.weeks_read_at ?? null, weeksError: c?.weeks_error ?? null });
      }
      case "new_key": {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(32))).map((x) => x.toString(16).padStart(2, "0")).join("");
        const { error } = await svc.from("samsara_config").update({ key_hash: await sha256Hex(key), key_created_at: now() }).eq("id", 1);
        if (error) return fail(error.message, 500);
        return json({ ok: true, key });     // shown once; only the hash is kept
      }
      case "set_kind": {
        if (b.kind !== "rolling_stop" && b.kind !== "red_light") return fail("Pick rolling stop or red light.");
        const { data: r } = await svc.from("samsara_inbox").update({ kind: b.kind })
          .eq("id", b.id).eq("status", "new").in("kind", ["other", "rolling_stop", "red_light"]).select("configuration_id");
        if (!r?.length) return fail("This alert was already handled.", 409);
        // The same Samsara automation always reports the same thing: remember it.
        if (r[0].configuration_id) {
          const { data: c } = await svc.from("samsara_config").select("alert_kinds").eq("id", 1).single();
          await svc.from("samsara_config").update({ alert_kinds: { ...(c?.alert_kinds ?? {}), [r[0].configuration_id]: b.kind } }).eq("id", 1);
        }
        return json({ ok: true });
      }
      case "send": return await send(b, admin);
      case "log_only": {
        const place = typedPlace(b.place);
        if (place) await svc.from("samsara_inbox").update({ place }).eq("id", b.id).eq("status", "new").is("place", null);
        const { data: r } = await svc.from("samsara_inbox").update({ status: "logged", last_error: null, ...by })
          .eq("id", b.id).or(stillOpen()).in("kind", TEXT_KINDS).select("*");
        if (!r?.length) return fail("Pick what happened first, or somebody already handled this alert.", 409);
        try { await ensureEntry(svc, r[0], admin.id); }
        catch (e) { await svc.from("samsara_inbox").update({ status: "new" }).eq("id", b.id); throw e; }
        return json({ ok: true });
      }
      case "called": {
        const { data: r } = await svc.from("samsara_inbox").update({ status: "logged", last_error: null, ...by })
          .eq("id", b.id).eq("status", "new").in("kind", CALL_KINDS).select("*");
        if (!r?.length) return fail("Somebody already handled this alert.", 409);
        try {
          const id = await ensureEntry(svc, r[0], admin.id);
          const { data: ev } = await svc.from("safety_events").select("description").eq("id", id).maybeSingle();
          // "coached" on purpose: a call is a talk, not yet a verbal warning. An admin can change it in the log.
          await svc.from("safety_events").update({ description: `${ev?.description ?? ""}\nCalled by ${admin.email ?? "an admin"}.`.trim(), action_taken: "coached", updated_at: now() }).eq("id", id);
        } catch (e) { await svc.from("samsara_inbox").update({ status: "new" }).eq("id", b.id); throw e; }
        return json({ ok: true });
      }
      case "skip": {
        // Only an untouched alert: one with a part already sent belongs in the log.
        const { data: r } = await svc.from("samsara_inbox").update({ status: "skipped", ...by })
          .eq("id", b.id).eq("status", "new").select("id");
        return r?.length ? json({ ok: true }) : fail("Somebody already handled this alert.", 409);
      }
      case "restore": {
        const { data: r } = await svc.from("samsara_inbox").update({ status: "new", handled_by: null, handled_by_email: null, handled_at: null })
          .eq("id", b.id).eq("status", "skipped").select("id");
        return r?.length ? json({ ok: true }) : fail("This alert is not skipped.", 409);
      }
      case "save_template": {
        if (!TEXT_KINDS.includes(b.kind)) return fail("Unknown violation.");
        const parts = Array.isArray(b.parts) ? b.parts.map((p: unknown) => String(p ?? "").trim()).filter(Boolean) : null;
        const bad = badParts(parts, true);
        if (bad) return fail(bad);
        const { error } = await svc.from("safety_text_templates").update({
          parts, updated_at: now(), approved_at: b.approve === true ? now() : null, approved_by_email: b.approve === true ? admin.email : null,
        }).eq("kind", b.kind);
        return error ? fail(error.message, 500) : json({ ok: true });
      }
      case "set_auto": {
        if (!TEXT_KINDS.includes(b.kind)) return fail("Unknown violation.");
        const { data: c, error: cErr } = await svc.from("samsara_config").select("auto_on").eq("id", 1).single();
        if (cErr) return fail(cErr.message, 500);
        const { [b.kind]: _was, ...autoOn } = c.auto_on ?? {};
        if (b.on === true) {
          const { data: t } = await svc.from("safety_text_templates").select("approved_at").eq("kind", b.kind).maybeSingle();
          if (!t?.approved_at) return fail("Approve the wording for this violation first.");
          autoOn[b.kind] = { since: now(), by: admin.id, email: admin.email };
        }
        const { error } = await svc.from("samsara_config").update({ auto_on: autoOn }).eq("id", 1);
        return error ? fail(error.message, 500) : json({ ok: true, autoOn });
      }
      case "set_calls": {
        // Starts with the last 24 hours, not further: before that, someone else may have had the truck.
        const { error } = await svc.from("samsara_config").update({ calls_on: b.on === true, calls_error: null, ...(b.on === true ? { calls_polled_to: null } : {}) }).eq("id", 1);
        return error ? fail(error.message, 500) : json({ ok: true, callsOn: b.on === true });
      }
      default: return fail("Unknown action");
    }
  } catch (e) {
    console.error("samsara-inbox:", (e as Error).message);
    return fail("Something went wrong. Try again.", 500);
  }
});
