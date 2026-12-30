// What to talk about, per topic. VGN has not approved the exact words yet; only admins see them.
// Every number and rule comes from a page linked under it (read 2026-12-30); the steps are our own advice.
// Change a number or a rule only together with its source.
(function (root) {
  "use strict";
  const GA = "Georgia CDL manual";
  const LESSONS = {
    speed: {
      title: "Give yourself room to stop", minutes: 1,
      fact: "419 feet", factNote: "the least a truck needs to stop from 55 mph, on a dry road with good brakes",
      why: "Twice the speed needs four times the braking distance. A few miles over feels like nothing, until traffic stops in front of you.",
      steps: ["Set the cruise at the posted limit, not at the truck's top speed.", "Look for the new limit early, before towns, ramps and work zones.", "On a wet road, slow down by about one third."],
      rule: "15 mph or more over the limit is a serious violation for a CDL. A second one within 3 years means 60 days without it.",
      sources: [[GA + ", section 2.6", "https://dds.georgia.gov/section-26"], ["49 CFR 383.51", "https://www.law.cornell.edu/cfr/text/49/383.51"]],
    },
    space: {
      title: "Count your seconds", minutes: 1,
      fact: "8 seconds", factNote: "the gap for a 70-foot truck above 40 mph",
      why: "The rule is 1 second for every 10 feet of truck, plus 1 more second above 40 mph. Most people guess too short.",
      steps: ["Pick a sign or a shadow. When the vehicle ahead passes it, start counting.", "If you reach it too early, ease off until you have your seconds.", "If a car cuts in, let it go and build the gap again."],
      rule: "Following too closely is a serious violation for a CDL.",
      sources: [[GA + ", section 2.7", "https://dds.georgia.gov/section-27"], ["49 CFR 383.51", "https://www.law.cornell.edu/cfr/text/49/383.51"]],
    },
    phone: {
      title: "Eyes up, phone away", minutes: 1,
      fact: "371 feet", factNote: "driven without looking, for one text at 55 mph",
      why: "A text takes the eyes off the road for about 4.6 seconds. That is longer than a football field.",
      steps: ["Put the phone in its holder before you roll, with the route already set.", "Need to type or read? Park first. A red light or a traffic jam still counts as driving.", "Use hands-free for calls, and keep them short."],
      rule: "Holding a phone or texting while driving a truck is not allowed, also when stopped in traffic.",
      sources: [[GA + ", section 2.9", "https://dds.georgia.gov/section-29"], ["49 CFR 392.82", "https://www.law.cornell.edu/cfr/text/49/392.82"], ["49 CFR 392.80", "https://www.law.cornell.edu/cfr/text/49/392.80"]],
    },
    belt: {
      title: "Click before you roll", minutes: 1,
      fact: "Every trip", factNote: "also the short ones",
      why: "The belt keeps you behind the wheel, so you can still steer when something goes wrong.",
      steps: ["Belt on before the brakes come off.", "Check that your passenger is buckled too.", "Belt twisted, stuck or damaged? Report it to dispatch before you drive."],
      rule: "The driver must wear the belt, and so must everyone in a seat that has one.",
      sources: [["49 CFR 392.16", "https://www.law.cornell.edu/cfr/text/49/392.16"]],
    },
    tired: {
      title: "Only sleep fixes tired", minutes: 1,
      fact: "Sleep", factNote: "the only safe cure when you are sleepy",
      why: "Most people are less alert at night, most of all after midnight and after many hours of driving.",
      steps: ["Feel sleepy? Get off the road at the next safe place and sleep. Even a nap can save your life.", "Tell dispatch. A late load is better than a tired driver.", "Rest before the trip, not only during it."],
      rule: "Nobody may drive a truck too tired to be safe, and no company may ask for it.",
      sources: [[GA + ", section 2.11", "https://dds.georgia.gov/section-211"], ["49 CFR 392.3", "https://www.law.cornell.edu/cfr/text/49/392.3"]],
    },
  };
  if (typeof module === "object" && module.exports) module.exports = LESSONS; else root.COACH_LESSONS = LESSONS;
})(typeof self !== "undefined" ? self : this);
