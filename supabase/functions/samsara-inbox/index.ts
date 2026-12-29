// samsara-inbox — what an admin does with a Samsara violation. ADMIN ONLY.
// actions: status | new_key | set_kind | send | log_only | skip | restore | save_template
//
// "send" is the only path from a Samsara violation to a driver's phone, and it
// runs only when an admin pressed Send on wording an admin approved.
// Deploy with --no-verify-jwt (browser-called; auth enforced in-code).
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { preflight, json, sha256Hex, bgRun, notifyDispatcher } from "../_shared/common.ts";
import { badParts, dispatcherText, safetyEntry, TEXT_KINDS } from "../_shared/samsara.ts";

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY       = Deno.env.get("SUPABASE_ANON_KEY")!;
const GV_SERVICE_URL = Deno.env.get("GV_SERVICE_URL")!;
const GV_SECRET      = Deno.env.get("GV_SERVICE_SECRET")!;
const STALE_MS       = 10 * 60_000;   // a send that stopped half way can be picked up again after this

const svc = createClient(SUPABASE_URL, Deno.env.get("SERVICE_ROLE_KEY")!);
const now = () => new Date().toISOString();
// Still open: not handled yet, stopped, or a send that died half way.
const stillOpen = () => `status.in.(new,failed),and(status.eq.sending,handled_at.lt.${new Date(Date.now() - STALE_MS).toISOString()})`;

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

// The place typed by the admin, kept for the safety log. Samsara's own place wins.
const typedPlace = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 160) : "") || null;
const fail = (msg: string, status = 400) => json({ ok: false, error: msg }, status);

// The safety log entry, once per violation: a second try reuses the first one.
async function ensureEntry(row: any, adminId: string): Promise<string> {
  if (row.safety_event_id) return row.safety_event_id;
  const { data, error } = await svc.from("safety_events")
    .insert({ ...safetyEntry(row), created_by: adminId }).select("id").single();
  if (error) throw new Error("Safety log: " + error.message);
  await svc.from("samsara_inbox").update({ safety_event_id: data.id }).eq("id", row.id);
  return data.id;
}

// Runs after the answer has gone back to the browser: three parts take the bot
// about a minute.
async function deliver(row: any, phone: string, parts: string[], eventId: string, notificationId: string) {
  let sent = row.parts_sent ?? 0, err = "";
  for (let i = sent; i < parts.length; i++) {
    try {
      const gv = await fetch(`${GV_SERVICE_URL}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": GV_SECRET },
        body: JSON.stringify({ to: phone, body: parts[i] }),
        signal: AbortSignal.timeout(90_000),
      });
      const out = await gv.json().catch(() => ({}));
      if (!gv.ok || out?.ok === false) { err = `The SMS bot refused part ${i + 1} (HTTP ${gv.status}).`; break; }
    } catch {
      err = `No answer from the SMS bot on part ${i + 1}. Check Google Voice before you try again: it may have gone out.`;
      break;
    }
    sent = i + 1;
    await svc.from("samsara_inbox").update({ parts_sent: sent }).eq("id", row.id);
  }
  if (err) {
    await svc.from("samsara_inbox").update({ status: "failed", last_error: err }).eq("id", row.id);
    await svc.from("sms_notifications").update({ status: sent ? "sent" : "failed", error_message: err }).eq("id", notificationId);
    return;
  }
  await svc.from("samsara_inbox").update({ status: "sent", last_error: null }).eq("id", row.id);
  await svc.from("sms_notifications").update({ error_message: null }).eq("id", notificationId);
  const { data: ev } = await svc.from("safety_events").select("description, action_taken").eq("id", eventId).maybeSingle();
  const description = `${ev?.description ?? ""}\nText sent to driver (${parts.length} parts).`.trim();
  await svc.from("safety_events").update({
    description,
    action_taken: !ev || ev.action_taken === "none" ? "coached" : ev.action_taken,
    updated_at: now(),
  }).eq("id", eventId);

  // Only once the driver has the whole text. The log says whether it went out.
  const d = await notifyDispatcher(svc, row.vehicle_id, dispatcherText(row));
  const who = d.name ? `Dispatcher ${d.name}` : "Dispatcher";
  await svc.from("safety_events").update({
    description: `${description}\n${who} ${d.sent ? "texted." : `not texted: ${d.why}.`}`, updated_at: now(),
  }).eq("id", eventId).eq("description", description);   // leave it alone if someone edited it meanwhile
}

async function send(b: any, admin: { id: string; email: string | null }): Promise<Response> {
  const parts = Array.isArray(b.parts) ? b.parts.map((p: unknown) => String(p ?? "").trim()) : null;
  const bad = badParts(parts);
  if (bad) return fail(bad);

  const { data: row } = await svc.from("samsara_inbox").select("*").eq("id", b.id).maybeSingle();
  if (!row) return fail("This alert is gone. Refresh the page.", 404);
  // A worse speeding can join a waiting alert (samsara-poll): the text must match what is logged.
  if (b.seen && Date.parse(b.seen) !== Date.parse(row.occurred_at)) return fail("A worse one just came in for this driver. Refresh the page and look again.", 409);
  if (!TEXT_KINDS.includes(row.kind)) return fail("Pick what happened first.");
  if (!row.driver_id) return fail("No driver on this truck in FleetGuard.");
  const [{ data: tpl }, { data: drv }, { data: ph }] = await Promise.all([
    svc.from("safety_text_templates").select("approved_at").eq("kind", row.kind).maybeSingle(),
    svc.from("drivers").select("on_vacation").eq("id", row.driver_id).maybeSingle(),
    svc.from("driver_phones").select("phone_number, sms_hold").eq("driver_id", row.driver_id).maybeSingle(),
  ]);
  if (!tpl?.approved_at) return fail("Approve the wording for this violation first (Texts and setup).");
  if (!ph?.phone_number) return fail("This driver has no phone number in FleetGuard.");
  if (ph.sms_hold) return fail("This driver's number is on SMS hold.");
  if (drv?.on_vacation) return fail("This driver is on vacation.");

  // Claim the row in one step, so two clicks (or two admins) cannot both send it.
  // Parts that already went out are never sent twice, and their wording is kept.
  const already = row.parts_sent ?? 0;
  const text = already ? [...row.message_parts.slice(0, already), ...parts!.slice(already)] : parts!;
  const { data: claimed, error } = await svc.from("samsara_inbox")
    .update({ status: "sending", message_parts: text, place: row.place ?? typedPlace(b.place), last_error: null, handled_by: admin.id, handled_by_email: admin.email, handled_at: now() })
    .eq("id", row.id).eq("occurred_at", row.occurred_at)
    .or(stillOpen())
    .select("*");
  if (error) return fail(error.message, 500);
  if (!claimed?.length) return fail("Somebody already handled this alert.", 409);

  try {
    const eventId = await ensureEntry(claimed[0], admin.id);
    // Logged before it is sent, so the driver's OK is matched to this text and
    // not to an older maintenance reminder (inbound-sms).
    let nId = claimed[0].notification_id;
    if (!nId) {
      const { data: n, error: nErr } = await svc.from("sms_notifications").insert({
        vehicle_id: row.vehicle_id, driver_id: row.driver_id, reminder_type: "safety_alert",
        phone_number: ph.phone_number, message_body: text.join("\n"), status: "sent", sent_at: now(),
      }).select("id").single();
      if (nErr) throw new Error("SMS log: " + nErr.message);
      nId = n.id;
      await svc.from("samsara_inbox").update({ notification_id: nId }).eq("id", row.id);
    } else {
      await svc.from("sms_notifications").update({ message_body: text.join("\n"), status: "sent", sent_at: now(), error_message: null }).eq("id", nId);
    }
    bgRun(deliver(claimed[0], ph.phone_number, text, eventId, nId));
    return json({ ok: true, sending: text.length - already });
  } catch (e) {
    await svc.from("samsara_inbox").update({ status: "failed", last_error: String((e as Error).message) }).eq("id", row.id);
    return fail(String((e as Error).message), 500);
  }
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
          milesAt: c?.miles_read_at ?? null, milesError: c?.miles_error ?? null, minOver: c?.min_over_mph ?? 15 });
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
          .eq("id", b.id).eq("status", "new").neq("kind", "speeding").select("configuration_id");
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
        try { await ensureEntry(r[0], admin.id); }
        catch (e) { await svc.from("samsara_inbox").update({ status: "new" }).eq("id", b.id); throw e; }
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
      default: return fail("Unknown action");
    }
  } catch (e) {
    console.error("samsara-inbox:", (e as Error).message);
    return fail("Something went wrong. Try again.", 500);
  }
});
