// Progress page: what counts as better. No page and no database in here:
//   node --test supabase/tests/coaching/progress.test.mjs
(function (root) {
  "use strict";
  // The fresh start VGN Safety asked for. Everything before it is the "before".
  const START = "2027-01-04";
  // Driving can only be compared from 2026-12-21 (Samsara's speeding settings changed before
  // it). Pre-trips go back further, so two holiday weeks do not make the start look too easy.
  const DRIVING_FROM = "2026-12-21", PRETRIPS_FROM = "2026-11-30";

  const has = (v) => typeof v === "number" && Number.isFinite(v);
  const sum = (ws, k) => ws.reduce((a, w) => a + w[k], 0);
  const avg = (k) => (ws) => { const x = ws.filter((w) => has(w[k])); return x.length ? sum(x, k) / x.length : null; };
  const last = (k) => (ws) => { const x = ws.filter((w) => has(w[k])).sort((a, b) => (a.week < b.week ? -1 : 1)); return x.length ? x[x.length - 1][k] : null; };
  const rate = (k, per, times) => (ws) => { const x = ws.filter((w) => has(w[k]) && w[per] > 0); return x.length ? (times * sum(x, k)) / sum(x, per) : null; };

  // up: more is better. least: a smaller change than this is "about the same", and so is one under 10%.
  const METRICS = [
    { key: "pretrip", label: "Trucks with a pre-trip, per week", up: true, goal: 30, least: 1, digits: 1, value: avg("pretrip"), from: PRETRIPS_FROM, of: "active" },
    { key: "over", label: "Driving time over the limit", unit: "%", goal: 3, least: 0.3, digits: 1, fixed: true, value: rate("overMin", "drive", 100), from: DRIVING_FROM },
    { key: "follow", label: "Too close, per 1,000 miles", goal: 3.5, least: 0.3, digits: 1, fixed: true, value: rate("follow", "miles", 1000), from: DRIVING_FROM },
    { key: "call", label: "Drivers in Call first, per week", goal: 0, least: 0.5, digits: 1, value: avg("call"), from: DRIVING_FROM },
    { key: "stops", label: "Rolling stops and red lights, per 10,000 miles", least: 0.2, digits: 1, fixed: true, value: rate("stops", "miles", 10000), from: DRIVING_FROM },
    { key: "thanks", label: "Drivers with a clean week, per week", up: true, least: 1, digits: 1, value: avg("thanks"), from: DRIVING_FROM },
    { key: "brake", label: "Brake checks overdue, end of week", goal: 0, least: 0.5, digits: 0, value: last("brake"), from: DRIVING_FROM },
    { key: "yard", label: "Yard checks overdue, end of week", goal: 0, least: 0.5, digits: 0, value: last("yard"), from: DRIVING_FROM },
  ];

  /** better | worse | same, or null when there is nothing to compare. */
  function verdict(m, before, now) {
    if (!has(before) || !has(now)) return null;
    const d = now - before;
    if (Math.abs(d) < Math.max(m.least, Math.abs(before) * 0.1)) return "same";
    return d > 0 === !!m.up ? "better" : "worse";
  }

  /**
   * weeks: [{ week, over, miles, drive, overMin, follow, stops, call, thanks, needed, done, pretrip, active, brake, yard }]
   * over: the week has ended. Only ended weeks count; the running one is shown, not judged.
   */
  function progress(weeks) {
    const ws = weeks.slice().sort((a, b) => (a.week < b.week ? -1 : 1));
    const since = ws.filter((w) => w.week >= START), ended = since.filter((w) => w.over);
    const rows = METRICS.map((m) => {
      const before = m.value(ws.filter((w) => w.week < START && w.week >= m.from)), now = m.value(ended);
      return { ...m, before, now, verdict: verdict(m, before, now), reached: has(m.goal) && has(now) ? (m.up ? now >= m.goal : now <= m.goal) : null,
        cells: since.map((w) => ({ week: w.week, over: w.over, value: m.value([w]), of: m.of && has(w[m.of]) ? w[m.of] : null })) };
    });
    const k = ended.filter((w) => has(w.needed));
    return { rows, weeks: since.map((w) => ({ week: w.week, over: w.over })), ended: ended.length, coaching: k.length ? { done: sum(k, "done"), needed: sum(k, "needed") } : null };
  }

  const show = (m, v) => (has(v) ? v.toLocaleString("en-US", { minimumFractionDigits: m.fixed ? m.digits : 0, maximumFractionDigits: m.digits }) + (m.unit || "") : "");

  const api = { START, DRIVING_FROM, PRETRIPS_FROM, METRICS, verdict, progress, show };
  if (typeof module === "object" && module.exports) module.exports = api; else root.Progress = api;
})(typeof self !== "undefined" ? self : this);
