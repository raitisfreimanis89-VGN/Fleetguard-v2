// Reading Samsara's messages (webhook and safety events), and the rules for a violation text.
// Pure functions only (no Deno, no database), so node can test them:
//   node --test supabase/tests/samsara/samsara.test.mjs

export type Kind = "speeding" | "rolling_stop" | "red_light" | "other";
export const TEXT_KINDS: Kind[] = ["speeding", "rolling_stop", "red_light"];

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

/** What samsara-poll asks Samsara for. Moderate is here because its top end rounds up to 10 over. */
export const EVENT_LABELS = ["RollingStop", "RanRedLight", "ModerateSpeeding", "HeavySpeeding", "SevereSpeeding"];

function addressOf(a: unknown): string | null {
  if (!isObj(a)) return clip(a, 160);
  return clip([a.street, a.city ?? a.neighborhood, a.state].filter((x) => typeof x === "string" && x.trim()).join(", "), 160);
}

/** One event from GET /safety-events/stream. */
export function parseSafetyEvent(ev: unknown, cfg: { min_over_mph: number }): Parsed {
  if (!isObj(ev)) return { type: "ignored", reason: "not an object" };
  const id = clip(ev.id, 80), when = isoTime(ev.startMs, ev.createdAtTime);
  if (!id || !when) return { type: "ignored", reason: "no id or time" };
  if (ev.eventState === "dismissed") return { type: "ignored", reason: "dismissed in Samsara" };
  const labels = (Array.isArray(ev.behaviorLabels) ? ev.behaviorLabels : []).map((l: unknown) => String(isObj(l) ? l.label : l));
  const row: Violation = {
    dedup_key: `event:${id}`, kind: "other", occurred_at: when, truck_number: clip(ev.asset?.name, 40),
    speed_mph: null, limit_mph: null, over_mph: null, place: addressOf(ev.location?.address),
    incident_url: safeUrl(ev.inboxEventUrl) ?? safeUrl(ev.incidentReportUrl), configuration_id: null,
  };
  if (labels.includes("RanRedLight")) return { type: "violation", row: { ...row, kind: "red_light" } };
  if (labels.includes("RollingStop")) return { type: "violation", row: { ...row, kind: "rolling_stop" } };
  if (!labels.some((l) => l.endsWith("Speeding"))) return { type: "ignored", reason: "not a violation we text about" };
  const top = num(ev.speedingMetadata?.maxSpeedKilometersPerHour), posted = num(ev.speedingMetadata?.postedSpeedLimitKilometersPerHour);
  if (!top || !posted) return { type: "ignored", reason: "speeding without a speed" };
  const speed_mph = mph(top), limit_mph = mph(posted), over_mph = speed_mph - limit_mph;
  if (over_mph < cfg.min_over_mph) return { type: "ignored", reason: `only ${over_mph} over` };
  return { type: "violation", row: { ...row, kind: "speeding", speed_mph, limit_mph, over_mph } };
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
/** The day in Chicago, YYYY-MM-DD: the safety log is kept in Chicago dates. */
export function chicagoDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: CT, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}
export function chicagoTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "numeric", minute: "2-digit" }).format(new Date(iso)).replace(/\u202f/g, " ") + " CT";
}

/** One short text for the dispatcher: who, truck, what, when, where. */
export function dispatcherText(r: Violation & { driver_name: string | null }): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: CT, month: "short", day: "numeric" }).format(new Date(r.occurred_at));
  const what = r.kind === "red_light" ? "Red light" : r.kind === "rolling_stop" ? "Rolling stop"
    : r.speed_mph !== null && r.limit_mph !== null ? `Speeding ${r.speed_mph} in a ${r.limit_mph}` : `Speeding ${r.over_mph} over the limit`;
  const text = `${r.driver_name ?? "Driver"} #${r.truck_number ?? "?"} - ${what}, ${day} ${chicagoTime(r.occurred_at)}${r.place ? ", " + r.place : ""}`;
  return text.normalize("NFKD").replace(/[^\x20-\x7E]/g, "").slice(0, PART_MAX).trim();
}

/** The safety log entry for a violation. */
export function safetyEntry(r: Violation & { vehicle_id: string | null; driver_id: string | null; driver_name: string | null }) {
  const what = r.kind === "speeding" ? "speeding" : r.kind === "red_light" ? "red light" : "rolling stop";
  const lines = [`Samsara ${what}, ${chicagoTime(r.occurred_at)}`];
  if (r.place) lines.push(r.place);
  if (r.kind === "speeding") {
    lines.push(r.speed_mph !== null && r.limit_mph !== null
      ? `${r.speed_mph} mph in a ${r.limit_mph} mph zone (+${r.over_mph})` : `${r.over_mph} mph over the limit`);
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
