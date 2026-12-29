// The one path from a Samsara violation to a driver's phone. Used by samsara-inbox
// (an admin pressed Send) and samsara-poll (an admin switched that violation to
// automatic). Either way the wording must be approved.
import { notifyDispatcher } from "./common.ts";
import { badParts, dispatcherText, safetyEntry, TEXT_KINDS } from "./samsara.ts";

const STALE_MS = 10 * 60_000;   // a send that stopped half way can be picked up again after this
const now = () => new Date().toISOString();

/** Still open: not handled yet, stopped, or a send that died half way. */
export const stillOpen = () => `status.in.(new,failed),and(status.eq.sending,handled_at.lt.${new Date(Date.now() - STALE_MS).toISOString()})`;

/** The place typed by the admin, kept for the safety log. Samsara's own place wins. */
export const typedPlace = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 160) : "") || null;

/** The safety log entry, once per violation: a second try reuses the first one. */
export async function ensureEntry(svc: any, row: any, adminId: string | null): Promise<string> {
  if (row.safety_event_id) return row.safety_event_id;
  const { data, error } = await svc.from("safety_events")
    .insert({ ...safetyEntry(row), created_by: adminId }).select("id").single();
  if (error) throw new Error("Safety log: " + error.message);
  await svc.from("samsara_inbox").update({ safety_event_id: data.id }).eq("id", row.id);
  return data.id;
}

/** Three parts take the bot about a minute. True when the driver has the whole text. */
async function deliver(svc: any, row: any, phone: string, parts: string[], eventId: string, notificationId: string): Promise<boolean> {
  let sent = row.parts_sent ?? 0, err = "";
  for (let i = sent; i < parts.length; i++) {
    try {
      const gv = await fetch(`${Deno.env.get("GV_SERVICE_URL")}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": Deno.env.get("GV_SERVICE_SECRET")! },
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
    return false;
  }
  await svc.from("samsara_inbox").update({ status: "sent", last_error: null }).eq("id", row.id);
  await svc.from("sms_notifications").update({ error_message: null }).eq("id", notificationId);
  const { data: ev } = await svc.from("safety_events").select("description, action_taken").eq("id", eventId).maybeSingle();
  const description = `${ev?.description ?? ""}\nText sent to driver${row.auto ? " automatically" : ""} (${parts.length} parts).`.trim();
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
  return true;
}

export type Sender = { id: string | null; email: string | null; auto?: boolean };
export type SendResult = { ok: true; sending: number; work: Promise<boolean> } | { ok: false; error: string; status: number };

/** Checks, claims and logs the alert, then starts sending. `work` ends when the last part is out. */
export async function sendAlert(svc: any, b: { id?: unknown; parts?: unknown; place?: unknown; seen?: unknown }, by: Sender): Promise<SendResult> {
  const fail = (error: string, status = 400): SendResult => ({ ok: false, error, status });
  const parts = Array.isArray(b.parts) ? b.parts.map((p: unknown) => String(p ?? "").trim()) : null;
  const bad = badParts(parts);
  if (bad) return fail(bad);

  const { data: row } = await svc.from("samsara_inbox").select("*").eq("id", b.id).maybeSingle();
  if (!row) return fail("This alert is gone. Refresh the page.", 404);
  // A worse speeding can join a waiting alert (samsara-poll): the text must match what is logged.
  if (b.seen && Date.parse(String(b.seen)) !== Date.parse(row.occurred_at)) return fail("A worse one just came in for this driver. Refresh the page and look again.", 409);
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

  // Claim the row in one step, so two clicks (or a click and the automatic round) cannot both send it.
  // Parts that already went out are never sent twice, and their wording is kept.
  const already = row.parts_sent ?? 0;
  const text = already ? [...row.message_parts.slice(0, already), ...parts!.slice(already)] : parts!;
  const { data: claimed, error } = await svc.from("samsara_inbox")
    .update({ status: "sending", message_parts: text, place: row.place ?? typedPlace(b.place), last_error: null, auto: by.auto === true, handled_by: by.id, handled_by_email: by.email, handled_at: now() })
    .eq("id", row.id).eq("occurred_at", row.occurred_at)
    .or(by.auto ? "status.in.(new)" : stillOpen())
    .select("*");
  if (error) return fail(error.message, 500);
  if (!claimed?.length) return fail("Somebody already handled this alert.", 409);

  try {
    const eventId = await ensureEntry(svc, claimed[0], by.id);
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
    return { ok: true, sending: text.length - already, work: deliver(svc, claimed[0], ph.phone_number, text, eventId, nId) };
  } catch (e) {
    await svc.from("samsara_inbox").update({ status: "failed", last_error: String((e as Error).message) }).eq("id", row.id);
    return fail(String((e as Error).message), 500);
  }
}
