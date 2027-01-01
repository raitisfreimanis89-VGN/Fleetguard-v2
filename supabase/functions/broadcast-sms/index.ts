import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SERVICE_ROLE_KEY")!;
const GV_SECRET    = Deno.env.get("GV_SERVICE_SECRET")!;

const sb = createClient(SUPABASE_URL, SERVICE_KEY);

serve(async (req) => {
  const apiKey = req.headers.get("x-api-key") ?? "";
  const bearer = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  if (!GV_SECRET || (apiKey !== GV_SECRET && bearer !== GV_SECRET)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* ignore */ }

  // ── check_new_truck_policy action ────────────────────────────
  // Read-only: confirm migration 010 is actually live, and show the current
  // policy + (optionally) where a specific truck sits today.
  if (body.action === "check_new_truck_policy") {
    const truck = (body.truck as string | undefined)?.trim();
    const { data: policy, error: polErr } = await sb.from("new_truck_policy").select("*").order("reminder_type");
    if (polErr) return new Response(JSON.stringify({ ok: false, migrationApplied: false, error: polErr.message }), { status: 200, headers: { "Content-Type": "application/json" } });

    let vehicleStatus: unknown = null;
    if (truck) {
      const { data: veh } = await sb.from("vehicles").select("id, truck_number, assigned_driver_id").eq("truck_number", truck).maybeSingle();
      if (veh) {
        const { data: dr } = veh.assigned_driver_id ? await sb.from("drivers").select("name").eq("id", veh.assigned_driver_id).maybeSingle() : { data: null };
        const { data: es } = await sb.from("vehicle_effective_schedules").select("*").eq("vehicle_id", veh.id);
        vehicleStatus = { truck: veh.truck_number, driver: dr?.name ?? null, schedules: es };
      } else {
        vehicleStatus = { error: "no vehicle with that truck_number" };
      }
    }

    return new Response(JSON.stringify({ ok: true, migrationApplied: true, policy, vehicleStatus }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── recent_otp_activity action ───────────────────────────────
  // All recent OTP requests across every driver (phone masked), to spot a
  // real delivery gap: many requested-but-never-consumed codes clustered in
  // one window. driver-otp-request never records send success/failure
  // itself (always returns generic ok), so consumed_at is the only signal.
  if (body.action === "recent_otp_activity") {
    const hours = Number(body.hours ?? 48);
    const since = new Date(Date.now() - hours * 3_600_000).toISOString();
    const { data: rows } = await sb.from("driver_otp_codes")
      .select("phone, created_at, expires_at, consumed_at, attempts")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(300);
    const list = rows ?? [];
    const consumed = list.filter((r) => r.consumed_at).length;
    const neverConsumed = list.filter((r) => !r.consumed_at).length;
    const masked = list.map((r) => ({
      phone: r.phone ? r.phone.slice(0, 7) + "****" : r.phone,
      created_at: r.created_at,
      consumed: !!r.consumed_at,
      attempts: r.attempts,
    }));
    return new Response(JSON.stringify({
      ok: true, windowHours: hours, total: list.length, consumed, neverConsumed, rows: masked,
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── apply_new_truck_exemption action ─────────────────────────
  // Calls the migration-010 Postgres function directly. Raises (surfaced as
  // a 400) if the truck number matches none or more than one vehicle.
  if (body.action === "apply_new_truck_exemption") {
    const truck    = (body.truck as string)?.trim();
    const received = (body.received as string)?.trim(); // YYYY-MM-DD
    if (!truck || !/^\d{4}-\d{2}-\d{2}$/.test(received ?? "")) {
      return new Response(JSON.stringify({ error: "truck and received (YYYY-MM-DD) required" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const { data, error } = await sb.rpc("apply_new_truck_exemption", { p_truck_number: truck, p_received: received });
    if (error) return new Response(JSON.stringify({ ok: false, error: error.message }), { status: 400, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, truck, received, result: data }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── set_vehicle_interval action ──────────────────────────────
  // Override interval_days on a vehicle's existing reminder_schedules row
  // (created earlier by apply_new_truck_exemption or the normal onboarding
  // flow). Only ever touches this one vehicle/reminder_type pair.
  if (body.action === "set_vehicle_interval") {
    const truck  = (body.truck as string)?.trim();
    const type   = (body.reminderType as string)?.trim();
    const days   = Number(body.intervalDays);
    if (!truck || !type || !Number.isFinite(days) || days <= 0) {
      return new Response(JSON.stringify({ error: "truck, reminderType, intervalDays required" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const { data: veh } = await sb.from("vehicles").select("id").eq("truck_number", truck).maybeSingle();
    if (!veh) return new Response(JSON.stringify({ error: "No vehicle with that truck_number", truck }), { status: 404, headers: { "Content-Type": "application/json" } });

    const { data: updated, error } = await sb.from("reminder_schedules")
      .update({ interval_days: days, updated_at: new Date().toISOString() })
      .eq("vehicle_id", veh.id).eq("reminder_type", type)
      .select("*");
    if (error) return new Response(JSON.stringify({ ok: false, error: error.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    if (!updated || updated.length === 0) {
      return new Response(JSON.stringify({ error: "No existing reminder_schedules row for this vehicle/type — nothing to update" }), { status: 404, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, truck, reminderType: type, intervalDays: days, row: updated[0] }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── dot_violation_summary action ─────────────────────────────
  // Read-only: every dot_inspections row, broken down by result and by
  // keyword hits in the notes (tire/brake/HOS/ELD/light/overweight/ABS),
  // plus which drivers/trucks recur. Used to prioritize coaching topics
  // with real fleet data instead of guessing.
  if (body.action === "dot_violation_summary") {
    const { data: rows } = await sb.from("dot_inspections")
      .select("id, vehicle_id, driver_id, inspection_date, result, notes")
      .order("inspection_date", { ascending: false })
      .limit(1000);
    const list = rows ?? [];

    const byResult: Record<string, number> = {};
    const keywordHits: Record<string, number> = {};
    const keywords = ["tire", "tyre", "brake", "abs", "hos", "eld", "light", "overweight", "coupling", "steering", "wheel", "horn", "wiper", "mirror"];
    const driverCount: Record<string, number> = {};

    for (const r of list) {
      byResult[r.result] = (byResult[r.result] ?? 0) + 1;
      const text = (r.notes ?? "").toLowerCase();
      for (const kw of keywords) if (text.includes(kw)) keywordHits[kw] = (keywordHits[kw] ?? 0) + 1;
      if (r.driver_id) driverCount[r.driver_id] = (driverCount[r.driver_id] ?? 0) + 1;
    }

    // Resolve driver names for anyone with 2+ entries (repeat pattern).
    const repeatDriverIds = Object.entries(driverCount).filter(([, c]) => c >= 2).map(([id]) => id);
    let repeatDrivers: unknown[] = [];
    if (repeatDriverIds.length) {
      const { data: drs } = await sb.from("drivers").select("id, name").in("id", repeatDriverIds);
      repeatDrivers = (drs ?? []).map((d) => ({ name: d.name, count: driverCount[d.id] }));
    }

    return new Response(JSON.stringify({
      ok: true,
      totalInspections: list.length,
      byResult,
      keywordHits,
      repeatDrivers,
      recentNonClean: list.filter((r) => r.result !== "pass").slice(0, 20).map((r) => ({ date: r.inspection_date, result: r.result, notes: r.notes })),
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── otp_check action ─────────────────────────────────────────
  if (body.action === "otp_check") {
    const phone = (body.phone as string)?.trim();
    const { data: rows } = await sb
      .from("driver_otp_codes")
      .select("created_at, expires_at, consumed_at, attempts")
      .eq("phone", phone)
      .order("created_at", { ascending: false })
      .limit(5);
    return new Response(JSON.stringify({ ok: true, rows }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  // ── health action ────────────────────────────────────────────
  // Read-only: recent SMS send outcomes + any stuck rows.
  if (body.action === "health") {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data: recent } = await sb.from("sms_notifications")
      .select("status, reminder_type, error_message, created_at")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(500);
    const counts: Record<string, number> = {};
    for (const r of recent ?? []) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const failures = (recent ?? []).filter((r) => r.status === "failed").slice(0, 15);
    // Pending rows older than 10 min = stuck (never flipped to sent/failed)
    const stuckCutoff = new Date(Date.now() - 600_000).toISOString();
    const stuck = (recent ?? []).filter((r) => r.status === "pending" && r.created_at < stuckCutoff).length;
    return new Response(JSON.stringify({
      ok: true,
      window: "7 days",
      countsByStatus: counts,
      failedCount: counts["failed"] ?? 0,
      stuckPending: stuck,
      recentFailures: failures,
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── inspect_vehicle action ───────────────────────────────────
  // Debug: why did a reminder fire while the dashboard shows green?
  if (body.action === "inspect_vehicle") {
    const truck = String(body.truck ?? "").trim();
    const { data: v } = await sb.from("vehicles")
      .select("id, truck_number, trailer_number, assigned_driver_id, assigned_dispatcher")
      .eq("truck_number", truck).maybeSingle();
    if (!v) return new Response(JSON.stringify({ error: "No vehicle", truck }), { status: 404, headers: { "Content-Type": "application/json" } });

    const { data: dr } = v.assigned_driver_id
      ? await sb.from("drivers").select("name, on_vacation").eq("id", v.assigned_driver_id).maybeSingle()
      : { data: null };

    const latest = async (table: string, col: string) => {
      const { data } = await sb.from(table).select(col).eq("vehicle_id", v.id).order(col, { ascending: false }).limit(1).maybeSingle();
      return (data as Record<string, string> | null)?.[col] ?? null;
    };
    const brake = await latest("brake_tests", "test_date");
    const tyre  = await latest("tyre_records", "photo_date");
    const svc   = await latest("service_records", "service_date");
    const maint = await latest("maintenance_records", "service_date");
    const dot   = await latest("dot_inspections", "inspection_date");

    const { data: scheds } = await sb.from("reminder_schedules")
      .select("vehicle_id, reminder_type, interval_days, warning_days_before, enabled")
      .or(`vehicle_id.eq.${v.id},vehicle_id.is.null`);
    // Inspections linked to this vehicle_id
    const { data: inspByVehicle } = await sb.from("inspections")
      .select("ref, submitted_at, truck_number, vehicle_id, tyres_flagged, checks_failed, overall_result")
      .eq("vehicle_id", v.id).order("submitted_at", { ascending: false }).limit(6);
    // Inspections by truck number — catches PTIs that never linked to a vehicle_id
    const { data: inspByTruck } = await sb.from("inspections")
      .select("ref, submitted_at, truck_number, vehicle_id, tyres_flagged")
      .eq("truck_number", truck).order("submitted_at", { ascending: false }).limit(6);
    // Recent tyre_records (what drives the dashboard tyre date)
    const { data: tyreRows } = await sb.from("tyre_records")
      .select("photo_date, created_at")
      .eq("vehicle_id", v.id).order("created_at", { ascending: false }).limit(6);

    const dsince = (d: string | null) => d ? Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000) : null;
    const svcDate = svc ?? maint;
    return new Response(JSON.stringify({
      ok: true,
      vehicle: v,
      driver: dr,
      lastDates: { brake, tyre, service: svcDate, dot },
      daysSince: { brake: dsince(brake), tyre: dsince(tyre), service: dsince(svcDate), dot: dsince(dot) },
      inspectionsByVehicle: inspByVehicle,
      inspectionsByTruckNumber: inspByTruck,
      tyreRecords: tyreRows,
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── set_last_tyre_date action ────────────────────────────────
  // Correct the photo_date on a vehicle's most-recent tyre_records row (used to
  // fix a PTI that stamped a stale draft date instead of the submission date).
  if (body.action === "set_last_tyre_date") {
    const truck = String(body.truck ?? "").trim();
    const date  = String(body.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Response(JSON.stringify({ error: "date must be YYYY-MM-DD" }), { status: 400, headers: { "Content-Type": "application/json" } });
    const { data: v } = await sb.from("vehicles").select("id").eq("truck_number", truck).maybeSingle();
    if (!v) return new Response(JSON.stringify({ error: "No vehicle", truck }), { status: 404, headers: { "Content-Type": "application/json" } });
    const { data: row } = await sb.from("tyre_records").select("id, photo_date, created_at").eq("vehicle_id", v.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!row) return new Response(JSON.stringify({ error: "No tyre_records for vehicle" }), { status: 404, headers: { "Content-Type": "application/json" } });
    const { error } = await sb.from("tyre_records").update({ photo_date: date }).eq("id", row.id);
    if (error) return new Response(JSON.stringify({ error: "Update failed", detail: error.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, truck, rowId: row.id, oldPhotoDate: row.photo_date, newPhotoDate: date, rowCreatedAt: row.created_at }), { headers: { "Content-Type": "application/json" } });
  }

  // ── list_dispatchers action ──────────────────────────────────
  if (body.action === "list_dispatchers") {
    const { data } = await sb.from("dispatcher_phones")
      .select("dispatcher_name, phone_number, sms_hold").order("dispatcher_name");
    return new Response(JSON.stringify({ ok: true, dispatchers: data }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── scan_all_pti_links action ────────────────────────────────
  // Fleet-wide audit: every inspection checked against (a) whether its
  // vehicle_id is set and resolvable, (b) whether the tyre_records row for
  // that date actually exists, (c) whether its stored truck_number label
  // still matches the linked vehicle's current truck_number. Read-only.
  if (body.action === "scan_all_pti_links") {
    const { data: insps } = await sb.from("inspections")
      .select("id, ref, vehicle_id, driver_id, truck_number, submitted_at, odometer, details")
      .order("submitted_at", { ascending: false }).limit(1000);
    const list = insps ?? [];

    const { data: allVeh } = await sb.from("vehicles").select("id, truck_number, assigned_driver_id");
    const vehByTruck  = new Map((allVeh ?? []).map((v) => [v.truck_number, v]));
    const vehByDriver = new Map((allVeh ?? []).filter((v) => v.assigned_driver_id).map((v) => [v.assigned_driver_id, v]));
    const vehById     = new Map((allVeh ?? []).map((v) => [v.id, v]));

    const { data: allTyre } = await sb.from("tyre_records").select("vehicle_id, photo_date");
    const tk = (vid: string, d: string) => `${vid}|${d}`;
    const tyreSet = new Set((allTyre ?? []).map((t) => tk(t.vehicle_id, t.photo_date)));

    const unresolved: unknown[] = [];
    const fixableNoLink: unknown[] = [];
    const missingTyreRecord: unknown[] = [];
    const labelMismatch: unknown[] = [];

    for (const insp of list) {
      const submittedDate = String(insp.submitted_at).split("T")[0];
      const vid = insp.vehicle_id as string | null;

      if (!vid) {
        const byTruck  = vehByTruck.get(insp.truck_number);
        const byDriver = insp.driver_id ? vehByDriver.get(insp.driver_id) : undefined;
        const resolved = byTruck ?? byDriver;
        if (resolved) {
          fixableNoLink.push({ ref: insp.ref, submittedDate, truckNumberOnRecord: insp.truck_number, resolvedVia: byTruck ? "truck_number" : "driver_assignment", resolvedVehicleId: resolved.id, resolvedTruckNumber: resolved.truck_number });
        } else {
          unresolved.push({ ref: insp.ref, submittedDate, truckNumberOnRecord: insp.truck_number, driverId: insp.driver_id });
        }
        continue;
      }

      const hasTyres = Array.isArray(insp.details?.tyres) && insp.details.tyres.length > 0;
      if (hasTyres && !tyreSet.has(tk(vid, submittedDate))) {
        missingTyreRecord.push({ ref: insp.ref, submittedDate, vehicleId: vid, truckNumberOnRecord: insp.truck_number });
      }

      const veh = vehById.get(vid);
      if (veh && veh.truck_number !== insp.truck_number) {
        labelMismatch.push({ ref: insp.ref, submittedDate, inspectionTruckNumber: insp.truck_number, currentVehicleTruckNumber: veh.truck_number, vehicleId: vid });
      }
    }

    return new Response(JSON.stringify({
      ok: true,
      totalInspections: list.length,
      unresolvedCount: unresolved.length,
      fixableNoLinkCount: fixableNoLink.length,
      missingTyreRecordCount: missingTyreRecord.length,
      labelMismatchCount: labelMismatch.length,
      unresolved, fixableNoLink, missingTyreRecord, labelMismatch,
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── test_vehicle_resolution action ───────────────────────────
  // Dry-run of driver-inspection's vehicle-resolution logic (primary match
  // by truck_number, then fallback to the driver's assigned vehicle). Writes
  // nothing — used to verify the fallback without a live driver session.
  if (body.action === "test_vehicle_resolution") {
    const truckNumber = String(body.truckNumber ?? "");
    const driverId = String(body.driverId ?? "");
    const { data: primary } = await sb.from("vehicles").select("id, truck_number").eq("truck_number", truckNumber).maybeSingle();
    let vehicleId = primary?.id ?? null;
    let usedFallback = false;
    if (!vehicleId && driverId) {
      const { data: fb } = await sb.from("vehicles").select("id, truck_number").eq("assigned_driver_id", driverId).maybeSingle();
      if (fb?.id) { vehicleId = fb.id; usedFallback = true; }
      return new Response(JSON.stringify({ ok: true, truckNumber, driverId, primaryMatch: null, fallbackMatch: fb ?? null, resolvedVehicleId: vehicleId, usedFallback }, null, 2), { headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, truckNumber, driverId, primaryMatch: primary, resolvedVehicleId: vehicleId, usedFallback }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── get_inspection action ────────────────────────────────────
  // Full row for a given inspection ref, including details.tyres/checks.
  if (body.action === "get_inspection") {
    const ref = String(body.ref ?? "").trim();
    const { data } = await sb.from("inspections").select("*").eq("ref", ref).maybeSingle();
    return new Response(JSON.stringify({ ok: true, inspection: data }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── backfill_inspection_link action ──────────────────────────
  // Fix a PTI whose vehicle_id resolution failed at submit time: set
  // inspections.vehicle_id, and (if missing) insert the tyre_records /
  // mileage_records rows that driver-inspection would have written.
  if (body.action === "backfill_inspection_link") {
    const ref = String(body.ref ?? "").trim();
    const { data: insp } = await sb.from("inspections").select("*").eq("ref", ref).maybeSingle();
    if (!insp) return new Response(JSON.stringify({ error: "No inspection with that ref" }), { status: 404, headers: { "Content-Type": "application/json" } });
    let veh: { id: string } | null = null;
    if (insp.vehicle_id) {
      veh = { id: insp.vehicle_id };
    } else {
      const { data: byTruck } = await sb.from("vehicles").select("id").eq("truck_number", insp.truck_number).maybeSingle();
      veh = byTruck;
      if (!veh && insp.driver_id) {
        const { data: byDriver } = await sb.from("vehicles").select("id").eq("assigned_driver_id", insp.driver_id).maybeSingle();
        veh = byDriver;
      }
    }
    if (!veh) return new Response(JSON.stringify({ error: "No vehicle resolves for this inspection (truck_number or driver assignment)", truck: insp.truck_number, driverId: insp.driver_id }), { status: 404, headers: { "Content-Type": "application/json" } });

    const steps: Record<string, unknown> = {};
    if (!insp.vehicle_id) {
      const { error } = await sb.from("inspections").update({ vehicle_id: veh.id }).eq("ref", ref);
      steps.inspectionLinked = !error;
    } else {
      steps.inspectionLinked = "already linked";
    }

    const submittedDate = String(insp.submitted_at).split("T")[0];
    const submittedTs = new Date(insp.submitted_at).getTime();
    const tyres = insp.details?.tyres ?? [];
    if (tyres.length) {
      // A tyre_records row written within 5 min of this submission is the SAME
      // write, possibly mis-dated by the old stale-draft bug - correct its date
      // rather than inserting a duplicate. Only insert if no such row exists.
      const { data: vehTyres } = await sb.from("tyre_records").select("id, photo_date, created_at").eq("vehicle_id", veh.id);
      const nearby = (vehTyres ?? []).find((r) => Math.abs(new Date(r.created_at).getTime() - submittedTs) < 5 * 60_000);
      if (nearby) {
        if (nearby.photo_date !== submittedDate) {
          const { error } = await sb.from("tyre_records").update({ photo_date: submittedDate }).eq("id", nearby.id);
          steps.tyreRecord = !error ? `corrected date ${nearby.photo_date} -> ${submittedDate}` : "correction failed";
        } else {
          steps.tyreRecord = "already correct";
        }
      } else {
        const readings = tyres.map((t: Record<string, unknown>) => ({ axleIndex: t.axleIndex, position: t.position, status: t.status, rating: t.rating, pressure: t.pressure ?? null }));
        const { error } = await sb.from("tyre_records").insert({ id: crypto.randomUUID(), vehicle_id: veh.id, photo_date: submittedDate, readings });
        steps.tyreRecord = !error ? "inserted (was genuinely missing)" : "insert failed";
      }
    }

    if (typeof insp.odometer === "number" && insp.odometer > 0) {
      const { data: existingMil } = await sb.from("mileage_records").select("id").eq("vehicle_id", veh.id).eq("date", submittedDate).maybeSingle();
      if (!existingMil) {
        const { error } = await sb.from("mileage_records").insert({ id: crypto.randomUUID(), vehicle_id: veh.id, driver_id: insp.driver_id, mileage: insp.odometer, date: submittedDate });
        steps.mileageRecordInserted = !error;
      } else {
        steps.mileageRecordInserted = "already exists for that date";
      }
    }

    return new Response(JSON.stringify({ ok: true, ref, vehicleId: veh.id, submittedDate, steps }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── find_vehicles action ─────────────────────────────────────
  // Debug: raw vehicle rows matching a truck number (ilike, trimmed) — used
  // to catch duplicates / stale rows that would make an exact-match lookup fail.
  if (body.action === "find_vehicles") {
    const truck = String(body.truck ?? "").trim();
    const { data } = await sb.from("vehicles").select("id, truck_number, trailer_number, assigned_driver_id, created_at").ilike("truck_number", `%${truck}%`);
    return new Response(JSON.stringify({ ok: true, count: data?.length ?? 0, vehicles: data }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── rename_driver action ─────────────────────────────────────
  // Debug/admin helper: rename a driver by exact (case-insensitive) old name.
  if (body.action === "rename_driver") {
    const oldName = String(body.oldName ?? "").trim();
    const newName = String(body.newName ?? "").trim();
    if (!oldName || !newName) return new Response(JSON.stringify({ error: "oldName and newName required" }), { status: 400, headers: { "Content-Type": "application/json" } });
    const { data: d } = await sb.from("drivers").select("id, name").ilike("name", oldName).maybeSingle();
    if (!d) return new Response(JSON.stringify({ error: "No driver by that name", oldName }), { status: 404, headers: { "Content-Type": "application/json" } });
    const { error } = await sb.from("drivers").update({ name: newName }).eq("id", d.id);
    if (error) return new Response(JSON.stringify({ error: "Update failed", detail: error.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, driverId: d.id, oldName: d.name, newName }), { headers: { "Content-Type": "application/json" } });
  }

  // ── set_vacation action ──────────────────────────────────────
  // Debug/admin helper: toggle a driver's on_vacation flag by exact name.
  if (body.action === "set_vacation") {
    const name = String(body.name ?? "").trim();
    const on   = !!body.on;
    const { data: d } = await sb.from("drivers").select("id, name").ilike("name", name).maybeSingle();
    if (!d) return new Response(JSON.stringify({ error: "No driver by that name", name }), { status: 404, headers: { "Content-Type": "application/json" } });
    const { error } = await sb.from("drivers").update({ on_vacation: on }).eq("id", d.id);
    if (error) return new Response(JSON.stringify({ error: "Update failed", detail: error.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, driver: d.name, on_vacation: on }), { headers: { "Content-Type": "application/json" } });
  }

  // ── update_dispatcher_phone action ───────────────────────────
  // Upsert a dispatcher's cell. Keyed by dispatcher_name (= vehicles.assigned_dispatcher).
  if (body.action === "update_dispatcher_phone") {
    const name = String(body.name ?? "").trim();
    const raw  = String(body.phone ?? "").trim();
    const digits = raw.replace(/\D/g, "");
    const phone = digits.length === 10 ? "+1" + digits
                : digits.length === 11 && digits[0] === "1" ? "+" + digits
                : raw.startsWith("+") ? raw : "";
    if (!name) return new Response(JSON.stringify({ error: "Missing name" }), { status: 400, headers: { "Content-Type": "application/json" } });
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return new Response(JSON.stringify({ error: "Invalid phone (E.164)", got: phone }), { status: 400, headers: { "Content-Type": "application/json" } });

    const { data: existing } = await sb.from("dispatcher_phones").select("phone_number").eq("dispatcher_name", name).maybeSingle();
    const now = new Date().toISOString();
    const { error } = await sb.from("dispatcher_phones").upsert({ dispatcher_name: name, phone_number: phone, sms_hold: false, updated_at: now }, { onConflict: "dispatcher_name" });
    if (error) return new Response(JSON.stringify({ error: "Update failed", detail: error.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    return new Response(JSON.stringify({ ok: true, dispatcher: name, oldPhone: existing?.phone_number ?? null, newPhone: phone, wasNew: !existing }), { headers: { "Content-Type": "application/json" } });
  }

  // ── add_driver action ────────────────────────────────────────
  // Create driver + vehicle + phone together. Refuses duplicates.
  if (body.action === "add_driver") {
    const name       = String(body.name ?? "").trim();
    const truck      = String(body.truck ?? "").trim();
    const trailer    = String(body.trailer ?? "").trim() || null;
    const dispatcher = String(body.dispatcher ?? "").trim() || "";
    const raw        = String(body.phone ?? "").trim();
    const digits     = raw.replace(/\D/g, "");
    const phone = digits.length === 10 ? "+1" + digits
                : digits.length === 11 && digits[0] === "1" ? "+" + digits
                : raw.startsWith("+") ? raw : "";
    if (!name || !truck) return new Response(JSON.stringify({ error: "name and truck required" }), { status: 400, headers: { "Content-Type": "application/json" } });
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return new Response(JSON.stringify({ error: "invalid phone", got: phone }), { status: 400, headers: { "Content-Type": "application/json" } });

    const { data: dupDriver } = await sb.from("drivers").select("id, name").ilike("name", name).maybeSingle();
    if (dupDriver) return new Response(JSON.stringify({ error: "driver already exists", existing: dupDriver }), { status: 409, headers: { "Content-Type": "application/json" } });

    const now = new Date().toISOString();
    const driverId = crypto.randomUUID();
    const { error: dErr } = await sb.from("drivers").insert({ id: driverId, name, on_vacation: false, created_at: now });
    if (dErr) return new Response(JSON.stringify({ error: "driver insert failed", detail: dErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    // Reuse the truck if it already exists, otherwise create it.
    const { data: veh } = await sb.from("vehicles").select("id").eq("truck_number", truck).maybeSingle();
    let vehicleId: string;
    if (veh) {
      vehicleId = veh.id;
      await sb.from("vehicles").update({ trailer_number: trailer, assigned_driver_id: driverId, assigned_dispatcher: dispatcher }).eq("id", vehicleId);
    } else {
      vehicleId = crypto.randomUUID();
      const { error: vErr } = await sb.from("vehicles").insert({ id: vehicleId, truck_number: truck, trailer_number: trailer, assigned_driver_id: driverId, assigned_dispatcher: dispatcher, created_at: now });
      if (vErr) return new Response(JSON.stringify({ error: "vehicle insert failed", detail: vErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    }

    const { error: pErr } = await sb.from("driver_phones").insert({ driver_id: driverId, phone_number: phone, verified: false, added_at: now, updated_at: now });
    if (pErr) return new Response(JSON.stringify({ error: "phone insert failed", detail: pErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    return new Response(JSON.stringify({ ok: true, driver: name, driverId, truck, trailer, dispatcher, phone, vehicleCreated: !veh }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── list_drivers_vehicles action ─────────────────────────────
  // All drivers with their currently-assigned truck (for name resolution).
  if (body.action === "list_drivers_vehicles") {
    const { data: drivers } = await sb.from("drivers").select("id, name").order("name");
    const { data: vehicles } = await sb.from("vehicles").select("id, truck_number, assigned_driver_id");
    const vehByDriver = new Map<string, { id: string; truck_number: string }>();
    for (const v of vehicles ?? []) if (v.assigned_driver_id) vehByDriver.set(v.assigned_driver_id, v);
    const out = (drivers ?? []).map((d) => ({
      name: d.name, driverId: d.id,
      truck: vehByDriver.get(d.id)?.truck_number ?? null,
      vehicleId: vehByDriver.get(d.id)?.id ?? null,
    }));
    return new Response(JSON.stringify({ ok: true, count: out.length, drivers: out }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── add_dot_batch action ─────────────────────────────────────
  // Insert DOT roadside inspections. items: [{driverId, vehicleId, date, result, notes}]
  if (body.action === "add_dot_batch") {
    const items = Array.isArray(body.items) ? body.items : [];
    const results: unknown[] = [];
    for (const it of items as Record<string, string>[]) {
      if (!/^(pass|violation|oos)$/.test(it.result)) { results.push({ driverId: it.driverId, ok: false, error: "bad result" }); continue; }
      // Resolve the driver's current truck unless a vehicleId is given explicitly.
      let vehicleId: string | null = (it.vehicleId as string) ?? null;
      if (!vehicleId && it.driverId) {
        const { data: veh } = await sb.from("vehicles").select("id").eq("assigned_driver_id", it.driverId).maybeSingle();
        vehicleId = (veh as { id: string } | null)?.id ?? null;
      }
      const { error } = await sb.from("dot_inspections").insert({
        id: crypto.randomUUID(),
        vehicle_id: vehicleId,
        driver_id: it.driverId ?? null,
        inspection_date: it.date,
        result: it.result,
        notes: it.notes ?? null,
      });
      results.push({ driverId: it.driverId, date: it.date, result: it.result, ok: !error, error: error?.message ?? null });
    }
    return new Response(JSON.stringify({ ok: true, inserted: (results as { ok: boolean }[]).filter((r) => r.ok).length, results }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── scan_stale_tyre action ───────────────────────────────────
  // Find vehicles whose LATEST tyre record is back-dated (photo_date well
  // before created_at) — the stale-draft bug. Cross-checks each against a PTI
  // submitted at the same moment so we only flag PTI-created rows, not manual
  // dispatcher entries. suggestedDate = the submission (created_at) date.
  if (body.action === "scan_stale_tyre") {
    const minGap = Number(body.minGapDays ?? 3);
    const { data: rows } = await sb.from("tyre_records")
      .select("vehicle_id, photo_date, created_at")
      .order("created_at", { ascending: false }).limit(3000);
    const latestByVeh = new Map<string, { photo_date: string; created_at: string }>();
    for (const r of rows ?? []) {
      if (r.vehicle_id && !latestByVeh.has(r.vehicle_id)) latestByVeh.set(r.vehicle_id, r);
    }
    const vehIds = [...latestByVeh.keys()];
    const { data: vehs } = await sb.from("vehicles").select("id, truck_number").in("id", vehIds);
    const vmap = new Map((vehs ?? []).map((v) => [v.id, v.truck_number]));
    const { data: insp } = await sb.from("inspections")
      .select("vehicle_id, submitted_at").order("submitted_at", { ascending: false }).limit(3000);
    const inspByVeh = new Map<string, number[]>();
    for (const i of insp ?? []) {
      if (!i.vehicle_id) continue;
      if (!inspByVeh.has(i.vehicle_id)) inspByVeh.set(i.vehicle_id, []);
      inspByVeh.get(i.vehicle_id)!.push(new Date(i.submitted_at).getTime());
    }
    const flagged: unknown[] = [];
    for (const [vid, r] of latestByVeh) {
      const gap = Math.floor((new Date(r.created_at.slice(0, 10)).getTime() - new Date(r.photo_date).getTime()) / 86_400_000);
      if (gap < minGap) continue;
      const createdMs = new Date(r.created_at).getTime();
      const ptiLinked = (inspByVeh.get(vid) ?? []).some((ms) => Math.abs(ms - createdMs) < 120_000);
      flagged.push({ truck: vmap.get(vid) ?? vid, photo_date: r.photo_date, created_at: r.created_at.slice(0, 10), gapDays: gap, ptiLinked, suggestedDate: r.created_at.slice(0, 10) });
    }
    (flagged as { gapDays: number }[]).sort((a, b) => b.gapDays - a.gapDays);
    return new Response(JSON.stringify({
      ok: true, minGap,
      flaggedCount: flagged.length,
      ptiLinkedCount: (flagged as { ptiLinked: boolean }[]).filter((f) => f.ptiLinked).length,
      flagged,
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

  // ── update_phone action ──────────────────────────────────────
  // Change a driver's cell number. Match by exact (case-insensitive) name;
  // refuse if the name is ambiguous so we never edit the wrong driver.
  if (body.action === "update_phone") {
    const name  = (body.name as string)?.trim();
    const raw   = (body.phone as string)?.trim() ?? "";
    const digits = raw.replace(/\D/g, "");
    const phone = digits.length === 10 ? "+1" + digits
                : digits.length === 11 && digits[0] === "1" ? "+" + digits
                : raw.startsWith("+") ? raw : "";
    if (!name)  return new Response(JSON.stringify({ error: "Missing name" }), { status: 400, headers: { "Content-Type": "application/json" } });
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return new Response(JSON.stringify({ error: "Invalid phone (E.164)", got: phone }), { status: 400, headers: { "Content-Type": "application/json" } });

    const { data: matches } = await sb.from("drivers").select("id, name").ilike("name", name);
    if (!matches || matches.length === 0) return new Response(JSON.stringify({ error: "No driver by that name", name }), { status: 404, headers: { "Content-Type": "application/json" } });
    if (matches.length > 1) return new Response(JSON.stringify({ error: "Ambiguous name — multiple drivers", matches }), { status: 409, headers: { "Content-Type": "application/json" } });

    const driverId = matches[0].id;
    const now = new Date().toISOString();
    const { data: existing } = await sb.from("driver_phones").select("phone_number").eq("driver_id", driverId).maybeSingle();

    let err;
    if (existing) {
      ({ error: err } = await sb.from("driver_phones").update({ phone_number: phone, verified: false, updated_at: now }).eq("driver_id", driverId));
    } else {
      ({ error: err } = await sb.from("driver_phones").insert({ driver_id: driverId, phone_number: phone, verified: false, added_at: now, updated_at: now }));
    }
    if (err) return new Response(JSON.stringify({ error: "Update failed", detail: err.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    return new Response(JSON.stringify({ ok: true, driver: matches[0].name, oldPhone: existing?.phone_number ?? null, newPhone: phone }), { headers: { "Content-Type": "application/json" } });
  }

  // ── create_test action ────────────────────────────────────────
  if (body.action === "create_test") {
    const phone = (body.phone as string)?.trim();
    if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) {
      return new Response(JSON.stringify({ error: "Invalid or missing phone (E.164)" }), {
        status: 400, headers: { "Content-Type": "application/json" },
      });
    }

    const driverId  = crypto.randomUUID();
    const vehicleId = crypto.randomUUID();
    const now       = new Date().toISOString();

    // 1. Insert driver
    const { error: dErr } = await sb.from("drivers").insert({
      id: driverId, name: "Test Driver", on_vacation: false, created_at: now,
    });
    if (dErr) return new Response(JSON.stringify({ error: "Driver insert failed", detail: dErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    // 2. Insert vehicle (truck + trailer)
    const { error: vErr } = await sb.from("vehicles").insert({
      id: vehicleId, truck_number: "TEST-TRK", trailer_number: "TEST-TRL",
      assigned_driver_id: driverId, assigned_dispatcher: "", created_at: now,
    });
    if (vErr) return new Response(JSON.stringify({ error: "Vehicle insert failed", detail: vErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    // 3. Insert phone
    const { error: pErr } = await sb.from("driver_phones").insert({
      driver_id: driverId, phone_number: phone, verified: false, added_at: now, updated_at: now,
    });
    if (pErr) return new Response(JSON.stringify({ error: "Phone insert failed", detail: pErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });

    return new Response(
      JSON.stringify({ ok: true, driverId, vehicleId, name: "Test Driver", truck: "TEST-TRK", trailer: "TEST-TRL", phone }),
      { headers: { "Content-Type": "application/json" } }
    );
  }

  // ── default: return eligible phone list ──────────────────────
  const { data: allDrivers } = await sb.from("drivers").select("id, name, on_vacation");
  const { data: phones, error: phonesErr } = await sb.from("driver_phones").select("driver_id, phone_number, sms_hold");

  if (phonesErr || !phones) {
    return new Response(
      JSON.stringify({ error: "Failed to load driver phones", detail: phonesErr?.message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  const withPhone  = new Set(phones.map((p) => p.driver_id));
  const onVacation = new Set((allDrivers ?? []).filter((d) => d.on_vacation).map((d) => d.id));
  const phoneMap   = new Map(phones.map((p) => [p.driver_id, p.phone_number]));
  // A number on SMS hold is usually parked because it is wrong or unverified,
  // so it must not get a broadcast either: that would text whoever owns it.
  const onHold     = new Set(phones.filter((p) => p.sms_hold).map((p) => p.driver_id));

  const eligible = (allDrivers ?? [])
    .filter((d) => withPhone.has(d.id) && !onVacation.has(d.id) && !onHold.has(d.id))
    .map((d) => ({ phone: phoneMap.get(d.id)!, name: d.name }));

  const noPhone = (allDrivers ?? [])
    .filter((d) => !withPhone.has(d.id))
    .map((d) => ({ id: d.id, name: d.name }));

  // Named so whoever runs the broadcast can see who was left out, and why.
  const held = (allDrivers ?? [])
    .filter((d) => onHold.has(d.id))
    .map((d) => ({ id: d.id, name: d.name }));

  return new Response(
    JSON.stringify({ ok: true, drivers: eligible, noPhone, held }),
    { headers: { "Content-Type": "application/json" } }
  );
});
