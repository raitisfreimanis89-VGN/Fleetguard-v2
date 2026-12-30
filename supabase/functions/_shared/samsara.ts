// Reading Samsara's messages (webhook and safety events), and the rules for a violation text.
// Pure functions only (no Deno, no database), so node can test them:
//   node --test supabase/tests/samsara/samsara.test.mjs

export type Kind = "speeding" | "rolling_stop" | "red_light" | "drowsy" | "phone" | "seat_belt" | "other";
export const TEXT_KINDS: Kind[] = ["speeding", "rolling_stop", "red_light"];
/**
 * A person calls the driver about these. They are never texted: not by a press, not
 * automatically, and the database refuses it too (migration 039).
 * The number is how many in 7 days ask for a call (VGN Safety, 2026-12-30).
 */
export const CALL_FROM: Partial<Record<Kind, number>> = { drowsy: 1, phone: 3, seat_belt: 3 };
export const CALL_KINDS = Object.keys(CALL_FROM) as Kind[];
/** Samsara's own names for them. */
export const CALL_LABELS: Record<string, Kind> = { Drowsy: "drowsy", MobileUsage: "phone", NoSeatbelt: "seat_belt" };

export interface Violation {
  dedup_key: string;
  kind: Kind;
  occurred_at: string;
  truck_number: string | null;
  speed_mph: number | null;
  limit_mph: number | null;
  over_mph: number | null;
  place: string | null;
  incident_url: string | null;
  configuration_id: string | null;
}
export type Parsed =
  | { type: "ping" }
  | { type: "ignored"; reason: string }
  | { type: "violation"; row: Violation };

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const mph = (kph: number) => Math.round(kph * 0.621371);
const num = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const clip = (v: unknown, n: number) => { const s = v === null || v === undefined ? "" : String(v).trim(); return s ? s.slice(0, n) : null; };

/** Every object in the message, outermost first. Depth-capped: the input is not ours. */
function* walk(v: unknown, depth = 0): Generator<Obj> {
  if (depth > 12) return;
  if (Array.isArray(v)) { for (const x of v) yield* walk(x, depth + 1); return; }
  if (!isObj(v)) return;
  yield v;
  for (const k of Object.keys(v)) yield* walk(v[k], depth + 1);
}

function isoTime(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (c === null || c === undefined || c === "") continue;
    const d = new Date(typeof c === "number" || /^\d{12,14}$/.test(String(c)) ? Number(c) : String(c));
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() > 2020) return d.toISOString();
  }
  return null;
}

function findVehicle(body: Obj): { id: string | null; name: string | null } {
  for (const o of walk(body)) {
    for (const key of ["vehicle", "device", "asset"]) {
      const v = o[key];
      if (isObj(v) && (v.name || v.id)) return { id: clip(v.id, 40), name: clip(v.name, 40) };
    }
  }
  return { id: null, name: null };
}

function findPlace(body: Obj): string | null {
  for (const o of walk(body)) {
    for (const key of ["formattedAddress", "formattedLocation", "reverseGeo", "address"]) {
      const v = o[key];
      if (typeof v === "string" && v.trim()) return clip(v, 160);
      if (isObj(v)) {
        const s = clip(v.formattedLocation ?? v.formattedAddress ?? v.formatted ?? v.name, 160);
        if (s) return s;
      }
    }
  }
  return null;
}

// The alert format does not document where the behaviour name sits, so look at
// every text value. Links are skipped: an id inside a URL means nothing.
function kindFromText(body: Obj): Kind {
  let red = false, stop = false;
  for (const o of walk(body)) {
    for (const v of Object.values(o)) {
      if (typeof v !== "string" || /^https?:/i.test(v)) continue;
      if (/red[\s_-]*light/i.test(v)) red = true;
      if (/(rolling|roll(ed)?)[\s_-]*stop|stop[\s_-]*sign/i.test(v)) stop = true;
    }
  }
  return red && !stop ? "red_light" : stop && !red ? "rolling_stop" : "other";
}

const safeUrl = (v: unknown) => {
  const s = clip(v, 500);
  return s && /^https:\/\/([a-z0-9-]+\.)*samsara\.com\//i.test(s) ? s : null;
};

export function parseSamsara(
  body: unknown,
  cfg: { min_over_mph: number; alert_kinds: Record<string, string> },
): Parsed {
  if (!isObj(body)) return { type: "ignored", reason: "not an object" };
  const type = String(body.eventType ?? "");
  if (type === "Ping") return { type: "ping" };

  if (type === "SpeedingEventEnded") {
    // Some Samsara events wrap the payload twice (data.data).
    const d: Obj = isObj(body.data?.data) ? body.data.data : isObj(body.data) ? body.data : {};
    const overKph = num(d.maxSpeedOverKph), limitKph = num(d.speedLimitPostedKph);
    if (overKph === null) return { type: "ignored", reason: "speeding without a speed" };
    const over = mph(overKph);
    if (over < cfg.min_over_mph) return { type: "ignored", reason: `only ${over} over` };
    const when = isoTime(d.startTime, d.endTime, body.eventTime);
    if (!when) return { type: "ignored", reason: "no time" };
    const v = findVehicle(d);
    const limit = limitKph === null ? null : mph(limitKph);
    return {
      type: "violation",
      row: {
        dedup_key: `speeding:${v.id ?? v.name ?? "?"}:${when}`,
        kind: "speeding", occurred_at: when, truck_number: v.name,
        speed_mph: limit === null ? null : limit + over, limit_mph: limit, over_mph: over,
        place: findPlace(d), incident_url: null, configuration_id: null,
      },
    };
  }

  // "AlertIncident" is what an automation sends; "Alert" is the older format.
  if (type === "AlertIncident" || type === "Alert") {
    const d: Obj = isObj(body.data) ? body.data : isObj(body.event) ? body.event : {};
    const v = findVehicle(d);
    const when = isoTime(d.happenedAtTime, d.startMs, d.startTime, body.eventTime, body.eventMs);
    if (!when) return { type: "ignored", reason: "no time" };
    const cfgId = clip(d.configurationId ?? d.alertId ?? d.alertConditionId, 80);
    const fromText = kindFromText(d);
    const learned = cfgId ? cfg.alert_kinds[cfgId] : undefined;
    const kind: Kind = fromText !== "other" ? fromText
      : learned === "rolling_stop" || learned === "red_light" ? learned : "other";
    return {
      type: "violation",
      row: {
        dedup_key: `alert:${cfgId ?? "?"}:${v.id ?? v.name ?? "?"}:${when}`,
        kind, occurred_at: when, truck_number: v.name,
        speed_mph: null, limit_mph: null, over_mph: null,
        place: findPlace(d), incident_url: safeUrl(d.incidentUrl), configuration_id: cfgId,
      },
    };
  }

  return { type: "ignored", reason: `event ${clip(type, 40) ?? "without a type"}` };
}

/** What samsara-poll asks the safety events for. */
export const STOP_LABELS = ["RollingStop", "RanRedLight"];

function addressOf(a: unknown): string | null {
  if (!isObj(a)) return clip(a, 160);
  // Samsara gives every name of a road: "I 85;US 29". One is enough.
  return clip([String(a.street ?? "").split(";")[0], a.city || a.neighborhood, a.state].filter((x) => typeof x === "string" && x.trim()).join(", "), 160);
}

/** One event from GET /safety-events/stream. */
export function parseSafetyEvent(ev: unknown): Parsed {
  if (!isObj(ev)) return { type: "ignored", reason: "not an object" };
  const id = clip(ev.id, 80), when = isoTime(ev.startMs, ev.createdAtTime);
  if (!id || !when) return { type: "ignored", reason: "no id or time" };
  if (ev.eventState === "dismissed") return { type: "ignored", reason: "dismissed in Samsara" };
  const labels = (Array.isArray(ev.behaviorLabels) ? ev.behaviorLabels : []).map((l: unknown) => String(isObj(l) ? l.label : l));
  const kind: Kind | null = labels.includes("RanRedLight") ? "red_light" : labels.includes("RollingStop") ? "rolling_stop" : null;
  if (!kind) return { type: "ignored", reason: "not a violation we text about" };
  return { type: "violation", row: {
    dedup_key: `event:${id}`, kind, occurred_at: when, truck_number: clip(ev.asset?.name, 40),
    speed_mph: null, limit_mph: null, over_mph: null, place: addressOf(ev.location?.address),
    incident_url: safeUrl(ev.inboxEventUrl) ?? safeUrl(ev.incidentReportUrl), configuration_id: null,
  } };
}

/** One drowsy, phone or seat belt event from GET /safety-events/stream. */
export function parseCallEvent(ev: unknown): Parsed {
  if (!isObj(ev)) return { type: "ignored", reason: "not an object" };
  const id = clip(ev.id, 80), when = isoTime(ev.startMs, ev.createdAtTime);
  if (!id || !when) return { type: "ignored", reason: "no id or time" };
  if (ev.eventState === "dismissed") return { type: "ignored", reason: "dismissed in Samsara" };
  const kinds = (Array.isArray(ev.behaviorLabels) ? ev.behaviorLabels : []).map((l: unknown) => CALL_LABELS[String(isObj(l) ? l.label : l)]).filter(Boolean);
  const kind = CALL_KINDS.find((k) => kinds.includes(k));          // drowsy wins when an event carries two
  if (!kind) return { type: "ignored", reason: "not something to call about" };
  return { type: "violation", row: {
    dedup_key: `event:${id}`, kind, occurred_at: when, truck_number: clip(ev.asset?.name, 40),
    speed_mph: null, limit_mph: null, over_mph: null, place: addressOf(ev.location?.address),
    incident_url: safeUrl(ev.inboxEventUrl) ?? safeUrl(ev.incidentReportUrl), configuration_id: null,
  } };
}

export interface SpeedingTrip { row: Violation; times: number; raw: unknown }
/**
 * One finished trip from GET /speeding-intervals/stream: its worst speeding, and
 * how many times the truck was over by the limit VGN set. Samsara's own severity
 * is not used: its "light" can be 17 mph over.
 */
export function parseSpeedingTrip(trip: unknown, cfg: { min_over_mph: number; org_id?: string | null }): SpeedingTrip | null {
  if (!isObj(trip) || !isObj(trip.asset) || !trip.asset.id || !Array.isArray(trip.intervals)) return null;
  const start = isoTime(trip.tripStartTime);
  if (!start) return null;
  const bad = trip.intervals.flatMap((i: any) => {
    const top = num(i?.maxSpeedKilometersPerHour), posted = num(i?.postedSpeedLimitKilometersPerHour), when = isoTime(i?.startTime);
    if (!top || !posted || !when || i.isDismissed === true) return [];
    // Like Samsara's own page: the speed is rounded down, the sign to the nearest.
    const speed = Math.floor(top / 1.609344 + 1e-6), limit = mph(posted);
    return speed - limit >= cfg.min_over_mph ? [{ i, when, speed, limit, over: speed - limit }] : [];
  });
  if (!bad.length) return null;
  const worst = bad.reduce((a: any, b: any) => (b.over > a.over ? b : a));
  const asset = clip(trip.asset.id, 40), org = /^\d+$/.test(cfg.org_id ?? "") ? cfg.org_id : null;
  return {
    times: bad.length,
    row: {
      dedup_key: `trip:${asset}:${Date.parse(start)}`, kind: "speeding", occurred_at: worst.when, truck_number: clip(trip.asset.name, 40),
      speed_mph: worst.speed, limit_mph: worst.limit, over_mph: worst.over, place: addressOf(worst.i.location?.address),
      incident_url: org ? `https://cloud.samsara.com/o/${org}/fleet/reports/safety/speeding/devices/${asset}/trip/${Date.parse(worst.when)}` : null,
      configuration_id: null,
    },
    raw: { tripStartTime: trip.tripStartTime, asset: trip.asset.id, intervals: bad.map((b: any) => b.i) },
  };
}

export const PART_MAX = 153;   // longer than this and Google Voice splits the text itself

/** Null when the text may go to a driver, otherwise what is wrong with it. */
export function badParts(parts: unknown, isTemplate = false): string | null {
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 4) return "A text needs 1 to 4 parts.";
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (typeof p !== "string" || !p.trim()) return `Part ${i + 1} is empty.`;
    if (!/^[\x20-\x7E]+$/.test(p)) return `Part ${i + 1} has a special character. Use plain letters, numbers and punctuation.`;
    if (p.length > (isTemplate ? 220 : PART_MAX)) return `Part ${i + 1} is too long (${p.length} characters, the limit is ${isTemplate ? 220 : PART_MAX}).`;
    if (!isTemplate && /[{}\[\]]/.test(p)) return `Part ${i + 1} still has a blank to fill in.`;
  }
  return null;
}

const CT = "America/Chicago";
/** One truck's odometer as the engine computer reports it. Rounded down, like the dash. */
export function parseOdometer(v: unknown): { truck_number: string; miles: number; read_at: string } | null {
  if (!isObj(v) || !isObj(v.obdOdometerMeters)) return null;
  const truck_number = clip(v.name, 40), meters = num(v.obdOdometerMeters.value), read_at = isoTime(v.obdOdometerMeters.time);
  const miles = meters === null ? 0 : Math.floor(meters / 1609.344);
  return truck_number && read_at && miles >= 1 && miles <= 9_999_999 ? { truck_number, miles, read_at } : null;
}

// ── Weekly coaching: one truck's week ──
/** Samsara's behavior names -> ours. The three "following" rows are one behavior in three strengths. */
const WEEK_EVENTS: Record<string, string> = {
  followingDistance: "following", followingDistanceModerate: "following", followingDistanceSevere: "following",
  mobileUsage: "phone", noSeatbelt: "belt", drowsy: "drowsy", distractedDrivingAutomatic: "inattentive", distractedDrivingManual: "inattentive",
  braking: "brake", harshTurn: "turn", rollingStop: "rolling", ranRedLight: "red",
};
export interface TruckWeek { truck_number: string; miles: number; drive_min: number; light_min: number; moderate_min: number; heavy_min: number; events: Record<string, number> }
/** One row of GET /safety-scores/vehicles. Only what happened has a row there, so the rest is zero. A row we cannot read makes the week unknown. */
export function parseWeek(v: unknown, names: Map<string, string>): TruckWeek | null {
  if (!isObj(v) || !Array.isArray(v.behaviors) || !Array.isArray(v.speeding)) return null;
  const truck_number = clip(names.get(String(v.vehicleId)), 40), meters = num(v.driveDistanceMeters), ms = num(v.driveTimeMilliseconds);
  if (!truck_number || meters === null || ms === null || meters < 0 || ms < 0) return null;
  const events: Record<string, number> = Object.fromEntries([...new Set(Object.values(WEEK_EVENTS))].map((k) => [k, 0]));
  for (const b of v.behaviors) {
    const key = WEEK_EVENTS[String(b?.behaviorType)], n = num(b?.count);
    if (!key) continue;
    if (n === null || n < 0) return null;
    events[key] += n;
  }
  const over: Record<string, number> = { light: 0, moderate: 0, heavy: 0, severe: 0 };
  for (const s of v.speeding) {
    const t = String(s?.speedingType), n = num(s?.durationMilliseconds);
    if (!(t in over)) continue;                    // maxSpeed counts the same minutes a second time
    if (n === null || n < 0) return null;
    over[t] += n;
  }
  const min = (x: number) => Math.round(x / 60_000);
  return { truck_number, miles: Math.floor(meters / 1609.344), drive_min: min(ms), light_min: min(over.light), moderate_min: min(over.moderate), heavy_min: min(over.heavy + over.severe), events };
}

/** Midnight in Chicago at the start of a day, summer or winter time. */
export function chicagoMidnight(day: string): string {
  for (const h of ["05", "06"]) {
    const iso = `${day}T${h}:00:00.000Z`;
    if (chicagoDate(iso) === day && new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "numeric", hourCycle: "h23" }).format(new Date(iso)).padStart(2, "0") === "00") return iso;
  }
  throw new Error("no midnight for " + day);
}
export const addDays = (day: string, n: number) => new Date(Date.parse(day + "T12:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
/** Samsara's speeding settings changed on 2026-12-19; the first whole week after it starts here (js/coach-core.js has the same day). */
export const WEEKS_FROM = "2026-12-21";
/** The Mondays to look at, this week first. */
export function weekStarts(at: Date, max = 5): string[] {
  const today = chicagoDate(at.toISOString()), monday = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
  return Array.from({ length: max }, (_, i) => addDays(monday, -7 * i)).filter((d) => d >= WEEKS_FROM);
}

/** The day in Chicago, YYYY-MM-DD: the safety log is kept in Chicago dates. */
export function chicagoDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: CT, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}
export function chicagoTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "numeric", minute: "2-digit" }).format(new Date(iso)).replace(/\u202f/g, " ") + " CT";
}

const chicagoDay = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: CT, month: "short", day: "numeric" }).format(new Date(iso));
const plain = (s: unknown) => String(s ?? "").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").normalize("NFKD").replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim();

/**
 * The approved wording with the blanks filled in, as the Safety log page fills it
 * (js/samsara.js; a test keeps the two the same). A value we do not have stays
 * visible as {blank}, and badParts refuses it. A long address is cut to city and state.
 */
export function fillParts(parts: string[], r: Violation & { driver_name: string | null }): string[] {
  const f = plain(r.driver_name).split(" ")[0], place = r.place ?? "";
  const fill = (where: string) => {
    const p = plain(where);
    const v: Record<string, unknown> = { name: (f === f.toUpperCase() ? f.charAt(0) + f.slice(1).toLowerCase() : f) || null, speed: r.speed_mph, limit: r.limit_mph, over: r.over_mph,
      when: `${chicagoDay(r.occurred_at)} at ${chicagoTime(r.occurred_at)}`, place: p ? " at " + p : "" };
    return parts.map((x) => x.replace(/\{(\w+)\}/g, (m, k) => (v[k] === null || v[k] === undefined ? m : String(v[k]))));
  };
  return [place, place.split(", ").slice(-2).join(", "), ""].map(fill).find((t) => t.every((x) => x.length <= PART_MAX)) ?? fill(place);
}

// ── Automatic texts: which waiting alerts go out without a press ──
export const AUTO = {
  FROM_HOUR: 9, TO_HOUR: 21,     // Chicago time; what happens at night waits for the morning
  MAX_AGE_H: 16,                 // older than this is left for an admin
  PER_DRIVER: 2,                 // texts to one driver in 24 hours, pressed ones included
  SPEEDING_GAP_H: 12,            // and never two speeding texts closer than this, or for the same day
  PER_DAY: 30,                   // all drivers together in 24 hours; a normal day has 11 to 16
  PER_ROUND: 3,                  // the bot needs about a minute for each
  PAUSE_MIN: 30,                 // after a text that did not go out
};
export type AutoOn = Partial<Record<Kind, { since: string; by: string | null; email: string | null }>>;
type Alert = Violation & { id: string; driver_id: string | null; vehicle_id: string | null; received_at: string; status: string; auto: boolean; handled_at: string | null; parts_sent: number };

/** `waiting`: open alerts. `recent`: alerts texted in the last two days. `trucks`: how they are now. */
export function pickAuto(at: Date, on: AutoOn, waiting: Alert[], recent: Alert[], trucks: { id: string; assigned_driver_id: string | null; shop_since?: string | null }[]): { send: Alert[]; note: string | null } {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "numeric", hourCycle: "h23" }).format(at));
  const ago = (iso: string | null) => (at.getTime() - Date.parse(iso ?? "")) / 3600_000;    // hours
  if (hour < AUTO.FROM_HOUR || hour >= AUTO.TO_HOUR) return { send: [], note: null };
  const stuck = recent.find((r) => r.auto && r.status !== "sent" && ago(r.handled_at) < AUTO.PAUSE_MIN / 60);
  if (stuck?.status === "sending") return { send: [], note: null };                          // the last round is still busy
  if (stuck) return { send: [], note: `The last automatic text did not go out. The next try is ${AUTO.PAUSE_MIN} minutes after it.` };
  const out = recent.filter((r) => r.status !== "failed" || r.parts_sent > 0), today = out.filter((r) => ago(r.handled_at) < 24);
  let left = AUTO.PER_DAY - today.filter((r) => r.auto).length;
  const send: Alert[] = [];
  for (const w of waiting) {
    const rule = on[w.kind], truck = trucks.find((t) => t.id === w.vehicle_id);
    if (!rule || !(Date.parse(w.received_at) > Date.parse(rule.since)) || !(ago(w.occurred_at) <= AUTO.MAX_AGE_H)) continue;
    // The driver was looked up when the alert came in: send only if they are still on that truck, and it is on the road.
    if (!w.driver_id || truck?.assigned_driver_id !== w.driver_id || truck.shop_since) continue;
    const same = (r: Alert) => r.driver_id === w.driver_id;
    if (send.some(same) || today.filter(same).length >= AUTO.PER_DRIVER) continue;
    if (w.kind === "speeding" && out.some((r) => same(r) && r.kind === "speeding"
      && (ago(r.handled_at) < AUTO.SPEEDING_GAP_H || chicagoDate(r.occurred_at) === chicagoDate(w.occurred_at)))) continue;
    if (left <= 0) return { send, note: `${AUTO.PER_DAY} automatic texts went out in 24 hours, so the rest wait for you.` };
    if (send.length === AUTO.PER_ROUND) break;
    send.push(w); left--;
  }
  return { send, note: null };
}

/** One short text for the dispatcher: who, truck, what, when, where. */
export function dispatcherText(r: Violation & { driver_name: string | null }): string {
  const what = r.kind === "red_light" ? "Red light" : r.kind === "rolling_stop" ? "Rolling stop"
    : r.speed_mph !== null && r.limit_mph !== null ? `Speeding ${r.speed_mph} in a ${r.limit_mph}` : `Speeding ${r.over_mph} over the limit`;
  const text = `${r.driver_name ?? "Driver"} #${r.truck_number ?? "?"} - ${what}, ${chicagoDay(r.occurred_at)} ${chicagoTime(r.occurred_at)}${r.place ? ", " + r.place : ""}`;
  return text.normalize("NFKD").replace(/[^\x20-\x7E]/g, "").slice(0, PART_MAX).trim();
}

/** The safety log entry for a violation. */
export function safetyEntry(r: Violation & { vehicle_id: string | null; driver_id: string | null; driver_name: string | null; times?: number }) {
  if (CALL_KINDS.includes(r.kind)) {
    const [what, event_type, severity] = r.kind === "drowsy" ? ["drowsy", "Drowsy / tired", "critical"] : r.kind === "phone" ? ["phone use", "Phone / distracted", "critical"] : ["no seat belt", "No seatbelt", "major"];
    const n = r.times ?? 1;
    return {
      event_date: chicagoDate(r.occurred_at), driver_id: r.driver_id, driver_name: r.driver_name ?? "Unknown driver",
      vehicle_id: r.vehicle_id, truck_number: r.truck_number, category: "camera", event_type, severity, source: "Samsara camera",
      description: [`Samsara ${what}, ${chicagoTime(r.occurred_at)}`, ...(r.place ? [r.place] : []), ...(n > 1 ? [`Marked ${n} times, this was the last.`] : [])].join("\n"),
      clip_url: r.incident_url,
    };
  }
  const what = r.kind === "speeding" ? "speeding" : r.kind === "red_light" ? "red light" : "rolling stop";
  const lines = [`Samsara ${what}, ${chicagoTime(r.occurred_at)}`];
  if (r.place) lines.push(r.place);
  if (r.kind === "speeding") {
    lines.push(r.speed_mph !== null && r.limit_mph !== null
      ? `${r.speed_mph} mph in a ${r.limit_mph} mph zone (+${r.over_mph})` : `${r.over_mph} mph over the limit`);
    if ((r.times ?? 1) > 1) lines.push(`Speeding ${r.times} times that day, this was the worst.`);
  }
  return {
    event_date: chicagoDate(r.occurred_at),
    driver_id: r.driver_id, driver_name: r.driver_name ?? "Unknown driver",
    vehicle_id: r.vehicle_id, truck_number: r.truck_number,
    category: "camera",
    event_type: r.kind === "speeding" ? "Speeding" : "Ran stop sign / red light",
    severity: r.kind === "speeding" && (r.over_mph ?? 0) >= 15 ? "critical" : "major",
    source: "Samsara camera",
    description: lines.join("\n"),
    clip_url: r.incident_url,
  };
}
