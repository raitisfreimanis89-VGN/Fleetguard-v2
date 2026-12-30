// Weekly coaching: the rules. No page and no database in here, so Node can test it:
//   node --test supabase/tests/coaching/coaching.test.mjs
// Nothing here sends anything. readyText() is only for an admin to copy.
(function (root) {
  "use strict";

  // Approved by VGN Safety on 2026-12-30. Change them only on their word, here and in the test.
  const RULES = {
    minMiles: 500,        // below this there is not enough driving to judge
    callDrowsy: 1,        // this many or more: a person calls, no automatic text
    callPhone: 3,
    callBelt: 3,
    tipSpeedPct: 5,       // % of driving time over the posted limit
    tipFollowPer1000: 5,  // "too close" alerts per 1,000 miles
    tipInattentive: 5,
    thanksMiles: 1000,
    thanksSpeedPct: 3,
    thanksFollowPer1000: 3,
    thanksHarsh: 1,       // one hard brake or turn may be the driver saving the day
  };

  // Samsara's speeding settings changed around 2026-12-19 (light speeding fell from 25% to
  // 4% of driving time overnight, while time above 75 mph stayed the same). This is the first
  // Monday after it: older weeks are never judged or compared on speed. Move the day whenever
  // those settings change (WEEKS_FROM in _shared/samsara.ts is the same day).
  const SPEED_FROM = "2026-12-21";

  const EVENTS = ["following", "phone", "belt", "drowsy", "inattentive", "brake", "turn", "rolling", "red"];
  const r1 = (v) => Math.round(v * 10) / 10;

  /**
   * Turns one raw week into the numbers people read. Max speed is never added: it overlaps the bands.
   * Every field must be there, zeros included. A missing one means "we do not know", never "clean".
   */
  function measure(w) {
    if (!w || !(w.driveMin > 0) || !(w.miles > 0)) return null;
    const over = w.light + w.moderate + w.heavy;
    if (!(over >= 0)) return null;
    const ev = w.events, known = !!ev && EVENTS.every((k) => ev[k] >= 0);
    const out = {
      miles: Math.round(w.miles), hours: Math.round(w.driveMin / 60),
      speedMin: Math.round(over), speedPct: w.start >= SPEED_FROM ? r1((100 * over) / w.driveMin) : null,
      hasEvents: known, followPer1000: known ? r1((1000 * ev.following) / w.miles) : null,
    };
    for (const k of EVENTS) out[k] = known ? ev[k] : null;
    return out;
  }

  /**
   * Who had the truck for all of [from, to). periods: rows of truck_drivers for this truck.
   * Null when it changed hands: nobody is judged on a week when someone else was driving.
   */
  function ownerOf(periods, from, to) {
    return (periods || []).find((p) => Date.parse(p.from_at) <= Date.parse(from) && (!p.to_at || Date.parse(p.to_at) >= Date.parse(to))) || null;
  }

  /**
   * week and last: { start, mine, over, miles, driveMin, light, moderate, heavy, events }
   * mine: the same driver had the truck for the whole week. over: the week has ended.
   */
  function decide(week, last) {
    const R = RULES;
    const now = week && week.mine ? measure(week) : null, before = last && last.mine ? measure(last) : null;
    const skip = (why) => ({ action: "none", topic: null, why, now, before });
    if (!week) return skip("No data from Samsara this week.");
    if (!week.mine) return skip("The truck changed drivers during the week, so nobody is judged on it.");
    if (!now) return skip("No driving this week, or the numbers are not complete.");
    if (!now.hasEvents) return skip("The camera alerts of this week are missing or not complete.");

    const res = (action, topic, why) => ({ action, topic, why, now, before });
    const times = (c) => (c === 1 ? "1 time" : c + " times");

    // Danger first, and before the mileage check: a short week does not make it safe.
    // The reason names every danger seen, not only the one that decides the topic.
    const danger = [["tired", "Drowsy", now.drowsy, R.callDrowsy, "drowsy"], ["phone", "Phone use", now.phone, R.callPhone, "phone"], ["belt", "No seat belt", now.belt, R.callBelt, "belt"]]
      .map(([topic, name, count, limit, key]) => ({ topic, name, count, size: count / limit, last: before && before.hasEvents ? before[key] : 0 }))
      .filter((x) => x.count > 0).sort((a, b) => b.size - a.size);
    if (danger.some((x) => x.size >= 1))
      return res("call", danger[0].topic, danger.map((x, i) => `${i ? x.name.toLowerCase() : x.name} ${times(x.count)}` + (x.last ? ` (${x.last} the week before)` : "")).join(", ") + ".");
    if (now.phone > 0) return res("tip", "phone", `Phone use marked ${times(now.phone)}.`);
    if (now.belt > 0) return res("tip", "belt", `No seat belt marked ${times(now.belt)}.`);
    if (now.miles < R.minMiles) return skip(`Only ${now.miles} miles this week, too little to judge.`);

    if (now.speedPct === null) return skip("Speeding was measured with other settings that week.");
    const tips = [
      ["speed", now.speedPct / R.tipSpeedPct, `Over the limit ${now.speedPct}% of driving time.`],
      ["space", now.followPer1000 / R.tipFollowPer1000, `Too close ${times(now.following)}, that is ${now.followPer1000} per 1,000 miles.`],
      ["phone", now.inattentive / R.tipInattentive, `Eyes off the road marked ${times(now.inattentive)}.`],
    ].filter((t) => t[1] >= 1).sort((a, b) => b[1] - a[1]);
    if (tips.length) return res("tip", tips[0][0], tips[0][2]);

    // Thanks needs a clean week in everything we see, not only in speeding.
    if (!week.over) return res("summary", null, "Nothing stands out so far. The week is not over.");
    if (now.miles >= R.thanksMiles && now.speedPct <= R.thanksSpeedPct && now.followPer1000 <= R.thanksFollowPer1000
      && now.inattentive + now.rolling + now.red === 0 && now.brake + now.turn <= R.thanksHarsh)
      return res("thanks", null, `${now.miles.toLocaleString("en-US")} miles, ${now.speedPct}% of driving time over the limit, ${now.following} "too close" alerts.`);
    return res("summary", null, "Nothing stands out this week.");
  }

  /** A text an admin can copy and send by hand. One Google Voice message: 153 characters. Null for a call. */
  const TEXT_MAX = 153;
  function readyText(first, d) {
    const n = (c) => (c === 1 ? "1 time" : c + " times"), m = d.now;
    if (d.action === "thanks") return `VGN Safety: Hi ${first}, ${m.miles.toLocaleString("en-US")} careful miles last week. Thank you for driving safe.`;
    if (d.action !== "tip") return null;
    return {
      speed: `VGN Safety: Hi ${first}, last week ${m.speedPct}% of your driving time was over the limit. Please set the cruise at the posted limit. Get home safe.`,
      space: `VGN Safety: Hi ${first}, last week you were too close to the vehicle ahead ${n(m.following)}. Please keep 8 seconds. Get home safe.`,
      phone: `VGN Safety: Hi ${first}, last week the camera saw ${m.phone ? "a phone in your hand " + n(m.phone) : "your eyes off the road " + n(m.inattentive)}. Please park before you read or type.`,
      belt: `VGN Safety: Hi ${first}, last week the camera saw no seat belt ${n(m.belt)}. Please buckle up before you roll, every trip.`,
    }[d.topic] || null;
  }

  const api = { RULES, SPEED_FROM, EVENTS, TEXT_MAX, measure, ownerOf, decide, readyText };
  if (typeof module === "object" && module.exports) module.exports = api; else root.Coach = api;
})(typeof self !== "undefined" ? self : this);
