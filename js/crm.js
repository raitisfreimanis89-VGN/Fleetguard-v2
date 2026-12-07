/* ==========================================================================
   FleetGuard recruiting CRM: Phase 2 screens.

   Reads the crm_* tables (row security: admins + crm_team only) and changes
   them ONLY through the database rule functions (crm_log_call, crm_request_docs,
   …), so every screen and the scheduled job apply the same rules.

   Pages: Recruiter desk, Pipeline, All drivers, driver profile, Free leads,
   Reports, Inactive outreach and Meta feedback (Phase 5, test mode only: a
   stand-in sender; nothing reaches a driver or Meta), CRM settings.

   Uses app.js globals at call time: sb, esc, navigate, currentPage,
   currentVehicleId, isAdmin, isRecruiter, canSeeCrm, pageAllowed, isCrmPage,
   showToast, closeNav. Defines window.CRM. No inline handlers: one delegated
   listener per event type, driven by data-crm-* attributes.
   ========================================================================== */
(function () {
  'use strict';

  const TZ = 'America/Chicago';
  const HOUR = 3600e3, DAY = 24 * HOUR;
  const STAGES = [
    { key: 'intake', label: 'Intake',          ms: ['app_received', 'first_conv'] },
    { key: 'docs',   label: 'Documents & MVR', ms: ['docs_requested', 'mvr_review'] },
    { key: 'ch',     label: 'Clearinghouse',   ms: ['mvr_approved', 'ch_pending', 'ch_cleared'] },
    { key: 'drug',   label: 'Drug test',       ms: ['dt_scheduled', 'dt_completed', 'dt_cleared'] },
    { key: 'orient', label: 'Orientation',     ms: ['orientation'] },
  ];
  const MS = {
    app_received:   ['Application received', 'Make first call'],
    first_conv:     ['First conversation', 'Request documents'],
    docs_requested: ['Documents requested', 'Follow up on documents'],
    mvr_review:     ['Documents received · MVR under review', 'Record MVR decision', 'MVR under review'],
    mvr_approved:   ['MVR approved', 'Start Clearinghouse'],
    ch_pending:     ['Clearinghouse pending', 'Check clearance'],
    ch_cleared:     ['Clearinghouse cleared', 'Schedule drug test'],
    dt_scheduled:   ['Drug test scheduled', 'Record test completed'],
    dt_completed:   ['Drug test completed · awaiting result', 'Check provider', 'Test done · awaiting result'],
    dt_cleared:     ['Drug test cleared', 'Schedule orientation'],
    orientation:    ['Orientation scheduled at the yard', 'Orientation at the yard', 'Orientation scheduled'],
  };
  const MS_ORDER = STAGES.flatMap(s => s.ms);
  const msLabel = m => (MS[m] || [m])[0];
  const msShort = m => (MS[m] || [m])[2] || (MS[m] || [m])[0];
  const stageOf = m => STAGES.find(s => s.ms.includes(m));
  const SOURCES = ['Indeed', 'Meta', 'Craigslist', 'Referral', 'Direct', 'Phone call', 'Other'];
  const CHILD = { 'crm-desk': 'desk', 'crm-pipeline': 'pipeline', 'crm-drivers': 'drivers', 'crm-free': 'free',
    'crm-outreach': 'outreach', 'crm-reports': 'reports', 'crm-meta': 'meta', 'crm-settings': 'settings' };
  const PAGE_OF = Object.fromEntries(Object.entries(CHILD).map(([k, v]) => [v, k]));

  /* UI state (not data) */
  const S = { scope: 'team', pipeOwner: 'team', q: '', filter: 'all', driverId: null, from: 'drivers', navOpen: null };
  let D = null;            // loaded data
  let profileCache = {};   // driverId -> { acts, ms }
  let modal = null;

  /* ── Small helpers ── */
  const h = v => (typeof esc === 'function' ? esc(v) : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const initials = n => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();
  const pill = (cls, t) => '<span class="crm-pill is-' + cls + '">' + h(t) + '</span>';
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  const T = v => new Date(v).getTime();
  const fmtDate = t => new Date(t).toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric' });
  const fmtTime = t => new Date(t).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  const fmtDT = t => fmtDate(t) + ', ' + fmtTime(t);
  const fmtDay = t => new Date(t).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const fmtPhone = p => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : (p || ''); };
  function fmtAge(ms) { const d = Math.floor(ms / DAY); if (d >= 1) return plural(d, 'day'); const hr = Math.floor(ms / HOUR); return hr >= 1 ? plural(hr, 'hour') : 'just now'; }
  const _parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function ctParts(t) { const o = {}; _parts.formatToParts(new Date(t)).forEach(p => { o[p.type] = p.value; }); return { y: +o.year, m: +o.month, d: +o.day, h: (+o.hour) % 24, mi: +o.minute }; }
  const _off = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' });
  function offsetMin(t) { const s = (_off.formatToParts(new Date(t)).find(p => p.type === 'timeZoneName') || {}).value || 'GMT-6'; const m = s.match(/GMT([+-])(\d+)(?::(\d+))?/); return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + (+m[3] || 0)) : 0; }
  function ct(y, m, d, hh, mi) { const g = Date.UTC(y, m - 1, d, hh || 0, mi || 0); let t = g - offsetMin(g) * 60000; t = g - offsetMin(t) * 60000; return t; }
  function dayStart(t) { const p = ctParts(t); return ct(p.y, p.m, p.d, 0, 0); }
  function addDays(t, n, hh, mi) { const p = ctParts(t); const b = new Date(Date.UTC(p.y, p.m - 1, p.d + n)); return ct(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate(), hh == null ? p.h : hh, mi == null ? p.mi : mi); }
  function inputToIso(v) { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/); return m ? new Date(ct(+m[1], +m[2], +m[3], +m[4], +m[5])).toISOString() : null; }
  function isoToInput(t) { const p = ctParts(t); const z = n => String(n).padStart(2, '0'); return p.y + '-' + z(p.m) + '-' + z(p.d) + 'T' + z(p.h) + ':' + z(p.mi); }
  function toast(msg, bad) { if (!msg) return; if (typeof showToast === 'function') showToast(msg, bad ? 'danger' : 'success'); else alert(msg); }

  /* ── Data ── */
  async function load(force) {
    if (D && !force && Date.now() - D.at < 30e3) return D;
    const q = (t, cols) => sb.from(t).select(cols);
    // Names of admins who add leads (not recruiters). Optional: a missing list only means "Admin".
    const staffP = q('crm_staff_names', 'user_id,display_name').then(r => r, () => ({ data: [] }));
    const res = await Promise.all([
      q('crm_team', 'user_id,display_name,active'),
      q('crm_drivers', 'id,full_name,phone,email,state,years_experience,otr_interest,phone_bad,sms_consent,sms_opt_out,email_consent,email_opt_out,review_with,is_test,created_at'),
      q('crm_applications', 'id,ref,driver_id,lead_id,source,intake,meta_lead_id,share_status,preference,program,received_at,is_test,created_by'),
      q('crm_attempts', 'id,application_id,driver_id,n,owner_id,milestone,milestone_at,status,wants_at,wants_by,qualified_at,qualified_by,appt_at,test_scheduled_at,test_done_at,exit_milestone,exit_at,exit_reason,exit_decided_by,exit_recorded_by,exit_owner_id,return_at,is_free,free_at,free_why,claimed_by,claimed_at,outreach_state,is_test,created_at'),
      q('crm_tasks', 'id,attempt_id,driver_id,owner_id,kind,label,due_at,status').eq('status', 'open'),
      q('crm_settings', 'intake_mode,test_mode,assign_mode,timezone,doc_reminder_hour,test_result_hours,return_days,outreach_mode,outreach_cadence,outreach_hour_from,outreach_hour_to,meta_mode,meta_share_website').eq('id', 1).maybeSingle(),
      q('crm_outreach_messages', 'id,attempt_id,driver_id,channel,day,due_at,status,reason,provider,sent_at').order('due_at', { ascending: false }).limit(2000),
    ]);
    const bad = res.find(r => r.error);
    if (bad) throw bad.error;
    const [team, drivers, apps, attempts, tasks, settings, msgs] = res.map(r => r.data);
    D = { team: team || [], drivers: drivers || [], apps: apps || [], attempts: attempts || [], tasks: tasks || [], settings: settings || {}, msgs: msgs || [], at: Date.now() };
    D.teamName = Object.fromEntries(D.team.map(t => [t.user_id, t.display_name]));
    const staff = await staffP;
    D.staffName = Object.fromEntries(((staff && !staff.error && staff.data) || []).map(t => [t.user_id, t.display_name]));
    D.drv = Object.fromEntries(D.drivers.map(d => [d.id, d]));
    D.app = Object.fromEntries(D.apps.map(a => [a.id, a]));
    profileCache = {};
    return D;
  }
  const ownerName = id => (id && D.teamName[id]) || 'Unassigned';
  const attemptsOf = driverId => D.attempts.filter(a => a.driver_id === driverId).sort((a, b) => a.n - b.n);
  const currentAttempt = driverId => { const l = attemptsOf(driverId); return l[l.length - 1]; };
  const appOfAtt = a => D.app[a.application_id];
  /* Which account entered a manual lead: recruiter name, else the admin's CRM name, else "Admin". */
  const addedBy = app => !app || app.intake === 'form' || !app.created_by ? null : D.teamName[app.created_by] || D.staffName[app.created_by] || 'Admin';
  const intakeLabel = app => {
    if (app.intake === 'form') return 'FleetGuards form';
    const by = addedBy(app);
    return app.meta_lead_id ? (by ? 'Meta form · added by ' + by : 'Meta form · manual') : (by ? 'Added by ' + by : 'Manual');
  };
  const PERSON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
  /* "Added by Carl" tag for manual leads; website leads say where they came from. */
  function byChip(app) {
    const by = addedBy(app);
    if (!by) return h(intakeLabel(app));
    return '<span class="crm-by" title="Entered by hand from ' + h(by) + '’s account">' + PERSON + (app.meta_lead_id ? 'Meta form · ' : '') + 'Added by <b>' + h(by) + '</b></span>';
  }
  const inScope = ownerId => S.scope === 'team' || ownerId == null || D.teamName[ownerId] === myName();
  const myName = () => (typeof CRM_ACCESS !== 'undefined' && CRM_ACCESS.name) || null;
  const testTag = rec => rec && rec.is_test ? ' <span class="crm-pill is-gray crm-test">TEST</span>' : '';
  const REASONS = {
    changed_mind:       ['Changed mind', 'inactive', 'Driver'],
    stopped_responding: ['Stopped responding', 'inactive', 'Unknown'],
    other_offer:        ['Accepted another offer', 'inactive', 'Driver'],
    lease_later:        ['Lease later', 'inactive', 'Driver'],
    not_qualify:        ['Does not qualify', 'closed', 'VGN'],
    mvr_declined:       ['MVR declined', 'closed', 'VGN'],
  };
  const reasonLabel = k => (REASONS[k] || [k || '—'])[0];
  /* After the documents: [next milestone, button label, needs confirmation, needs a date, date must be past] */
  const NEXT = {
    mvr_approved: ['ch_pending',  'Start Clearinghouse'],
    ch_pending:   ['ch_cleared',  'Record Clearinghouse cleared', true],
    ch_cleared:   ['dt_scheduled', 'Schedule drug test', false, true],
    dt_scheduled: ['dt_completed', 'Record test completed', false, true, true],
    dt_completed: ['dt_cleared',  'Record test cleared', true],
    dt_cleared:   ['orientation', 'Schedule orientation at the yard', false, true],
  };
  const freeList = () => D.attempts.filter(a => a.is_free && a.status === 'inactive' && !a.claimed_by).sort((a, b) => T(a.free_at) - T(b.free_at));
  /* New leads nobody owns yet ("Nobody — first to claim"), newest first. */
  const unclaimedList = () => D.attempts.filter(a => a.status === 'open' && !a.owner_id).sort((a, b) => T(appOfAtt(b).received_at) - T(appOfAtt(a).received_at));
  const CLOCK = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const BELL = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10 21h4"/></svg>';
  function fmtWait(ms) {
    const m = Math.floor(ms / 60e3); if (m < 1) return 'just now'; if (m < 60) return m + ' min';
    const hr = Math.floor(m / 60); if (hr < 24) return plural(hr, 'hour'); return plural(Math.floor(hr / 24), 'day');
  }
  /* Waiting time: neutral under 15 min, amber up to 1 hour, red after. */
  function waitChip(t) {
    const ms = Date.now() - T(t), cls = ms >= HOUR ? 'is-late' : ms >= 15 * 60e3 ? 'is-warn' : 'is-fresh';
    return '<span class="crm-wait ' + cls + '" title="Waiting since ' + h(fmtDT(t)) + '">' + CLOCK + h(fmtWait(ms)) + '</span>';
  }
  function newLeadRow(a, from) {
    const d = D.drv[a.driver_id], app = appOfAtt(a);
    return '<div class="crm-newlead"><span class="crm-av" aria-hidden="true">' + h(initials(d.full_name)) + '</span>'
      + '<a class="crm-newlead-main" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="' + h(from) + '"><b>' + h(d.full_name) + testTag(d) + '<span class="crm-newtag">NEW</span></b>'
      + '<small>' + h(app.source) + ' · ' + h(intakeLabel(app)) + '</small></a>'
      + waitChip(app.received_at) + '<button class="crm-claim-btn" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">Claim</button></div>';
  }
  function newLeadsAlert() {
    const u = unclaimedList(); if (!u.length) return '';
    return '<div class="crm-alert" role="status">' + BELL + '<span><b>' + plural(u.length, 'new lead') + '</b> waiting for an owner. First to claim owns the lead.</span>'
      + '<button class="v2-btn-ghost" type="button" data-crm-act="show-new">Show me</button></div>';
  }
  /* One status for an attempt, used by the directory, profile and free queue. */
  function attStatus(a) {
    if (a.status === 'open') return ['blue', a.n > 1 && a.milestone === 'app_received' ? 'Returning · needs a call' : msShort(a.milestone)];
    if (a.status === 'closed') return ['red', 'Closed by VGN'];
    if (a.claimed_by) return ['gray', 'Returned · ' + a.claimed_by];
    if (a.is_free) return ['green', 'Free to claim'];
    return ['amber', 'Inactive · returns ' + (a.return_at ? fmtDate(a.return_at) : '—')];
  }

  /* ── Phase 5: contact permission per channel, outreach and Meta states ── */
  function chan(d, ch) {
    if (ch === 'sms') {
      if (d.phone_bad) return ['red', 'Wrong number'];
      if (d.sms_opt_out) return ['gray', 'Opted out'];
      return d.sms_consent ? ['green', 'Consent on file'] : ['amber', 'No consent'];
    }
    if (!d.email) return ['gray', 'No email'];
    if (d.email_opt_out) return ['gray', 'Opted out'];
    return d.email_consent ? ['green', 'Consent on file'] : ['amber', 'No consent'];
  }
  const MSG_ST = { scheduled: ['blue', 'Scheduled'], sent_test: ['green', 'Sent (test)'], suppressed: ['gray', 'Cancelled'], failed: ['red', 'Failed'] };
  const chName = (ch, day) => (day != null ? 'Day ' + day + ' ' : '') + (ch === 'sms' ? 'text' : 'email');
  function outState(a) {
    const mode = D.settings.outreach_mode || 'off';
    if (a.status === 'closed') return ['red', 'Excluded · closed by VGN'];
    if (a.claimed_by) return ['gray', 'Stopped · claimed by ' + a.claimed_by];
    switch (a.outreach_state) {
      case 'enrolled': return ['blue', 'In sequence'];
      case 'stopped': return ['gray', 'Stopped'];
      case 'not_eligible': return ['amber', 'Not eligible'];
      case 'excluded': return ['red', 'Excluded'];
    }
    if (!a.is_test) return ['gray', 'Waits for live sending'];
    return mode === 'test' ? ['blue', 'Starts at the next job run'] : ['gray', 'Outreach is off'];
  }
  const isAdminNow = () => typeof isAdmin === 'function' && isAdmin();
  const ELIG = { ready: 'green', withheld: 'amber', needs_match: 'amber', internal: 'gray' };
  const DELIV = { pending: ['gray', 'Not sent'], failed: ['red', 'Failed'], accepted_test: ['green', 'Accepted (test)'] };

  function nextAction(a) {
    if (a.status !== 'open') return '—';
    const t = D.tasks.filter(x => x.attempt_id === a.id).sort((x, y) => T(x.due_at) - T(y.due_at))[0];
    if (t) return t.label;
    if (a.milestone === 'first_conv' && !a.wants_at) return 'Confirm interest, then request documents';
    if (a.milestone === 'orientation' && a.appt_at) return 'Orientation ' + fmtDT(a.appt_at) + ' at the yard';
    if (a.n > 1 && a.milestone === 'app_received') return 'Call the returning driver';
    return (MS[a.milestone] || [])[1] || '';
  }
  function dueLabel(t) {
    const now = Date.now(), due = T(t.due_at);
    if (due < now) return '<span class="crm-due is-late">Overdue ' + fmtAge(now - due) + '</span>';
    if (dayStart(due) === dayStart(now)) return '<span class="crm-due is-today">Today ' + fmtTime(due) + '</span>';
    return '<span class="crm-due">' + fmtDT(due) + '</span>';
  }
  function whoCell(d, sub) {
    return '<span class="crm-who"><span class="crm-av" aria-hidden="true">' + h(initials(d.full_name)) + '</span><span><b>' + h(d.full_name) + testTag(d) + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</span></span>';
  }
  function tile(acc, num, label, sub, hero) {
    return '<div class="crm-tile ' + acc + (hero ? ' is-hero' : '') + '"><span class="crm-tile-label">' + label + '</span><span class="crm-tile-num">' + num + '</span>' + (sub ? '<span class="crm-tile-sub">' + sub + '</span>' : '') + '</div>';
  }
  function panel(acc, title, count, body) {
    return '<article class="v2-panel ' + acc + '"><div class="v2-panel-head"><span class="v2-panel-ic">' + IC.dot + '</span><h2>' + title + '</h2>' + (count != null ? '<span class="v2-panel-count">' + count + '</span>' : '') + '</div><div class="v2-panel-body crm-pad">' + body + '</div></article>';
  }
  function seg(act, opts, cur) {
    return '<div class="crm-seg" role="group">' + opts.map(o => '<button type="button" class="' + (o[0] === cur ? 'is-on' : '') + '" aria-pressed="' + (o[0] === cur) + '" data-crm-act="' + act + '" data-v="' + h(o[0]) + '">' + h(o[1]) + '</button>').join('') + '</div>';
  }
  function head(title, sub, actions) {
    return '<div class="crm-head"><div class="v2-page-head"><h1>' + title + '</h1>' + (sub ? '<p>' + sub + '</p>' : '') + '</div>' + (actions ? '<div class="crm-head-actions">' + actions + '</div>' : '') + '</div>';
  }
  const IC = {
    dot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2Z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3l4 4-4 4"/><path d="M3 7h18"/><path d="M7 21l-4-4 4-4"/><path d="M21 17H3"/></svg>',
    claim: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M16 11h6"/></svg>',
  };
  const profileHref = id => '#/crm/driver/' + encodeURIComponent(id);

  /* ════════════════════════ RECRUITER DESK ════════════════════════ */
  function desk() {
    const now = Date.now(), endToday = addDays(dayStart(now), 1, 0, 0);
    const due = D.tasks.filter(t => T(t.due_at) < endToday && inScope(t.owner_id)).sort((a, b) => T(a.due_at) - T(b.due_at));
    const late = due.filter(t => T(t.due_at) < now).length;
    const kinds = { docs: 0, callback: 0, test_result: 0 }; due.forEach(t => { kinds[t.kind] = (kinds[t.kind] || 0) + 1; });
    // New applications: leads nobody owns yet on top, then everyone else; newest first in each.
    const fresh = D.attempts.filter(a => a.status === 'open' && a.milestone === 'app_received' && inScope(a.owner_id))
      .sort((a, b) => (!a.owner_id === !b.owner_id ? 0 : a.owner_id ? 1 : -1) || T(appOfAtt(b).received_at) - T(appOfAtt(a).received_at));
    const unclaimed = unclaimedList(), freeN = freeList().length + unclaimed.length;
    const ws = dayStart(now), we = addDays(ws, 7, 0, 0);
    const yard = D.attempts.filter(a => a.status === 'open' && a.milestone === 'orientation' && a.appt_at && T(a.appt_at) >= ws && T(a.appt_at) < we && inScope(a.owner_id));
    const mine = myName();
    let o = head('Recruiter desk', h(fmtDay(now)) + ' · Chicago time',
      seg('scope', [['team', 'Team work'], ['mine', mine ? 'My work (' + mine + ')' : 'My work']], S.scope)
      + '<button class="v2-btn-primary" type="button" data-crm-act="add-lead">' + IC.plus + 'Add lead</button>');
    o += testBanner() + newLeadsAlert();
    o += '<div class="crm-tiles">'
      + tile(late ? 'v2-accent-amber' : 'v2-accent-green', due.length, 'Follow-ups due today', [kinds.docs && plural(kinds.docs, 'document'), kinds.callback && plural(kinds.callback, 'callback'), kinds.test_result && plural(kinds.test_result, 'test result')].filter(Boolean).join(' · ') || 'All clear', true)
      + tile('v2-accent-cyan', fresh.length, 'New applications', 'Waiting for a first call')
      + tile(unclaimed.length ? 'v2-accent-amber' : 'v2-accent-green', freeN, 'Free leads', unclaimed.length ? plural(unclaimed.length, 'new lead') + ' · ' + freeList().length + ' returning' : 'Either recruiter can claim')
      + tile('v2-accent-blue', yard.length, 'Yard orientations', 'Next 7 days')
      + '</div>';
    let rows = due.map(t => {
      const a = D.attempts.find(x => x.id === t.attempt_id), d = D.drv[t.driver_id], app = a && appOfAtt(a);
      if (!a || !d) return '';
      return '<tr data-crm-driver="' + h(d.id) + '" data-from="desk" tabindex="0"><td>' + whoCell(d, h(app ? app.source : '')) + '</td><td>' + h(t.label) + '</td><td>' + dueLabel(t) + '</td><td>' + h(ownerName(t.owner_id)) + '</td><td class="crm-go">' + IC.chev + '</td></tr>';
    }).join('');
    if (!rows) rows = '<tr><td colspan="5" class="crm-empty">Nothing due today' + (S.scope === 'mine' && mine ? ' for ' + h(mine) : '') + '.</td></tr>';
    const follow = '<section class="v2-table-card"><div class="crm-block-head"><h2>Today’s follow-ups</h2><span class="crm-note">Overdue first, then by due time · ' + (S.scope === 'team' ? 'whole team' : h(mine || 'mine')) + '</span></div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Driver</th><th>Next action</th><th>Due</th><th>Owner</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
    const na = fresh.map(a => { if (!a.owner_id) return newLeadRow(a, 'desk'); const d = D.drv[a.driver_id], app = appOfAtt(a); return '<a class="crm-mini" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="desk">' + whoCell(d, h(app.source) + ' · ' + h(intakeLabel(app)) + ' · ' + fmtAge(Date.now() - T(app.received_at)) + ' ago') + '<span class="crm-mini-r">' + h(ownerName(a.owner_id)) + '</span></a>'; }).join('') || '<p class="crm-note">No one is waiting for a first call.</p>';
    const yd = yard.map(a => { const d = D.drv[a.driver_id]; return '<a class="crm-mini" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="desk">' + whoCell(d, 'Orientation at the yard') + '<span class="crm-mini-r">' + h(fmtDT(a.appt_at)) + '</span></a>'; }).join('') || '<p class="crm-note">No yard appointments in the next 7 days.</p>';
    const im = D.settings.intake_mode;
    const intake = '<div class="crm-kv"><span>FleetGuards landing page</span>' + (im === 'all' ? pill('green', 'Automatic') : im === 'test_only' ? pill('amber', 'Test leads only') : pill('gray', 'Off')) + '</div>'
      + '<div class="crm-kv"><span>Indeed, Craigslist, phone, referrals, Meta Instant Forms</span>' + pill('gray', 'Add lead') + '</div>';
    o += '<div class="crm-grid-2"><div class="crm-stack">' + follow + '<div id="crm-new-apps">' + panel('v2-accent-cyan', 'New applications', fresh.length, na) + '</div></div>'
      + '<div class="crm-stack">' + panel(unclaimed.length ? 'v2-accent-amber' : 'v2-accent-green', 'Free to claim', freeN,
        unclaimed.map(a => newLeadRow(a, 'desk')).join('') + (freeList().slice(0, 5).map(a => { const d = D.drv[a.driver_id]; return '<div class="crm-mini">' + whoCell(d, h(a.free_why || '') + ' · ' + h(reasonLabel(a.exit_reason).toLowerCase())) + '<button class="crm-btn-soft" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">Claim</button></div>'; }).join('')
          || (unclaimed.length ? '' : '<p class="crm-note">No free leads. New leads nobody owns yet show here, and drivers whose attempt ended once they get back in touch or after 30 days.</p>'))
        + '<p class="crm-note crm-mt">First recruiter to claim owns the lead.</p>')
      + panel('v2-accent-blue', 'Yard appointments · next 7 days', yard.length, yd)
      + panel('v2-accent-amber', 'Lead intake', null, intake) + '</div></div>';
    return o;
  }
  function testBanner() {
    return D.settings.test_mode ? '<div class="crm-banner is-test"><b>Test mode.</b> New records are marked TEST until go-live. Website applications reach the CRM only when sent as tests.</div>' : '';
  }

  /* ════════════════════════ PIPELINE ════════════════════════ */
  function pipeline() {
    const open = D.attempts.filter(a => a.status === 'open' && (S.pipeOwner === 'team' || ownerName(a.owner_id) === S.pipeOwner));
    const names = D.team.filter(t => t.active).map(t => t.display_name).sort();
    let o = head('Pipeline', 'Current recruiting attempts by stage. Cards don’t move by dragging: open a card and record the step.',
      seg('pipe-owner', [['team', 'All recruiters']].concat(names.map(n => [n, n])), S.pipeOwner));
    o += testBanner();
    o += '<div class="crm-board">' + STAGES.map(st => {
      const cards = open.filter(a => st.ms.includes(a.milestone)).sort((a, b) => st.ms.indexOf(a.milestone) - st.ms.indexOf(b.milestone) || T(a.milestone_at) - T(b.milestone_at));
      return '<section class="crm-col" data-stage="' + st.key + '" aria-label="' + h(st.label) + '"><div class="crm-col-head"><h2>' + h(st.label) + '</h2><span class="crm-col-n">' + cards.length + '</span></div>'
        + '<p class="crm-col-ms">' + st.ms.map(msShort).map(h).join(' → ') + '</p>'
        + cards.map(a => {
          const d = D.drv[a.driver_id], app = appOfAtt(a), late = D.tasks.some(t => t.attempt_id === a.id && T(t.due_at) < Date.now());
          return '<a class="crm-card' + (late ? ' is-late' : '') + (a.owner_id ? '' : ' is-unclaimed') + '" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="pipeline" draggable="true" data-att="' + h(a.id) + '">'
            + '<span class="crm-card-name">' + h(d.full_name) + testTag(d) + (a.owner_id ? '' : '<span class="crm-newtag">NEW</span>') + '</span>'
            + '<span class="crm-card-ms">' + h(a.n > 1 && a.milestone === 'app_received' ? 'Returning driver · attempt #' + a.n : msLabel(a.milestone)) + '</span>'
            + (addedBy(app) ? '<span class="crm-card-by">' + PERSON + 'Added by ' + h(addedBy(app)) + '</span>' : '')
            + '<span class="crm-card-meta">' + h(app.source) + ' / ' + h(ownerName(a.owner_id)) + ' · ' + fmtAge(Date.now() - T(a.milestone_at)) + ' in step</span>'
            + '<span class="crm-card-next">' + (late ? '⚠ ' : '') + h(nextAction(a)) + '</span></a>';
        }).join('') + (cards.length ? '' : '<p class="crm-col-empty">No drivers here</p>') + '</section>';
    }).join('') + '</div>';
    return o;
  }

  /* ════════════════════════ ALL DRIVERS ════════════════════════ */
  function drivers() {
    const q = S.q.trim().toLowerCase();
    const list = D.drivers.map(d => ({ d, a: currentAttempt(d.id) })).filter(x => x.a).map(x => ({ ...x, app: appOfAtt(x.a) }))
      .filter(x => !q || (x.d.full_name + ' ' + x.d.phone + ' ' + fmtPhone(x.d.phone) + ' ' + x.app.source + ' ' + x.app.ref).toLowerCase().includes(q))
      .filter(x => S.filter === 'all' || (S.filter === 'review' ? !!x.d.review_with : S.filter === 'free' ? (x.a.is_free && !x.a.claimed_by) : x.a.status === S.filter))
      .sort((a, b) => T(b.app.received_at) - T(a.app.received_at));
    let o = head('All drivers', 'Applications, ownership and recruiting history across all sources',
      '<button class="v2-btn-primary" type="button" data-crm-act="add-lead">' + IC.plus + 'Add lead</button>');
    o += testBanner();
    o += '<div class="crm-toolbar"><input class="v2-input crm-search" type="search" placeholder="Search name, phone, source or APP number" value="' + h(S.q) + '" data-crm-input="q" aria-label="Search drivers"/>'
      + seg('filter', [['all', 'All'], ['open', 'Active'], ['free', 'Free'], ['inactive', 'Inactive'], ['closed', 'Closed'], ['review', 'Needs review']], S.filter) + '</div>';
    let rows = list.map(x => {
      const s = attStatus(x.a), st = pill(s[0], s[1]);
      const rev = x.d.review_with && D.drv[x.d.review_with] ? ' · <span class="crm-warn">same phone as ' + h(D.drv[x.d.review_with].full_name) + '</span>' : '';
      return '<tr data-crm-driver="' + h(x.d.id) + '" data-from="drivers" tabindex="0"><td>' + whoCell(x.d, h(fmtPhone(x.d.phone)) + rev) + '</td><td>' + h(x.app.source) + '</td><td>' + byChip(x.app) + '</td><td>' + st + '</td><td>' + h(ownerName(x.a.owner_id)) + '</td><td>' + h(x.app.ref) + '</td><td>' + h(fmtDate(x.app.received_at)) + '</td></tr>';
    }).join('');
    if (!rows) rows = '<tr><td colspan="7" class="crm-empty">' + (D.drivers.length ? 'No drivers match.' : 'No drivers yet. Use “Add lead”, or wait for a website application.') + '</td></tr>';
    o += '<section class="v2-table-card"><div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Driver</th><th>Original source</th><th>Intake</th><th>Status or milestone</th><th>Owner</th><th>Application</th><th>Applied</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
    return o;
  }

  /* ════════════════════════ DRIVER PROFILE ════════════════════════ */
  function profile(p) {
    const d = D.drv[S.driverId];
    if (!d) return head('Driver not found', 'It may have been removed. <a href="#/crm/drivers" data-crm-go="crm-drivers">Back to All drivers</a>');
    const atts = attemptsOf(d.id), a = atts[atts.length - 1], app = appOfAtt(a), open = a.status === 'open';
    const sub = [d.state, d.years_experience != null ? d.years_experience + ' years of driving experience' : 'Experience not recorded',
      d.otr_interest === 'yes' ? 'OTR lease interest confirmed' : d.otr_interest ? 'OTR lease interest: ' + d.otr_interest : 'OTR interest not recorded'].filter(Boolean).map(h).join(' · ');
    const st = attStatus(a), canClaim = a.status === 'inactive' && a.is_free && !a.claimed_by, canReply = a.status === 'inactive' && !a.is_free && !a.claimed_by;
    const actions = open && !a.owner_id
      ? '<button class="crm-claim-btn" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">Claim this lead</button><button class="v2-btn-primary" type="button" data-crm-act="call" data-id="' + h(a.id) + '">' + IC.phone + 'Log call</button>'
      : open
      ? '<button class="v2-btn-ghost" type="button" data-crm-act="transfer" data-id="' + h(a.id) + '">' + IC.swap + 'Transfer</button><button class="v2-btn-primary" type="button" data-crm-act="call" data-id="' + h(a.id) + '">' + IC.phone + 'Log call</button>'
      : canClaim ? '<button class="v2-btn-primary" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">' + IC.claim + 'Claim lead</button>'
      : canReply ? '<button class="v2-btn-ghost" type="button" data-crm-act="reply" data-id="' + h(a.id) + '">Driver got back in touch</button>' : '';
    let o = '<nav class="crm-crumb" aria-label="Breadcrumb"><a href="#/crm/' + h(S.from) + '" data-crm-go="' + h(PAGE_OF[S.from] || 'crm-drivers') + '">‹ ' + h(({ desk: 'Recruiter desk', pipeline: 'Pipeline', drivers: 'All drivers', free: 'Free leads', reports: 'Recruiting reports', outreach: 'Inactive outreach', meta: 'Meta feedback' })[S.from] || 'All drivers') + '</a></nav>';
    o += head(h(d.full_name) + testTag(d), sub, actions);
    if (d.phone_bad) o += '<div class="crm-banner is-bad"><b>Wrong number:</b> ' + h(fmtPhone(d.phone)) + ' — calls and texts are blocked. <button class="crm-link" type="button" data-crm-act="fix-phone" data-id="' + h(d.id) + '">Correct the number</button></div>';
    if (d.review_with && D.drv[d.review_with]) o += '<div class="crm-banner is-warn"><b>Needs review:</b> same phone as <a href="' + profileHref(d.review_with) + '" data-crm-driver="' + h(d.review_with) + '" data-from="drivers">' + h(D.drv[d.review_with].full_name) + '</a>. Not merged automatically.</div>';
    o += '<div class="crm-band"><div class="crm-band-item"><span>' + (open ? 'Current milestone' : 'Status') + '</span><b>' + h(open ? msLabel(a.milestone) : st[1]) + '</b></div><div class="crm-band-item"><span>' + (open ? 'Assigned to' : 'Owner when it ended') + '</span><b>' + h(ownerName(open ? a.owner_id : a.exit_owner_id)) + '</b></div><div class="crm-band-item"><span>Original source</span><b>' + h(app.source) + '</b></div>' + (addedBy(app) ? '<div class="crm-band-item"><span>Added by</span><b>' + h(addedBy(app)) + '<small class="crm-band-sub">' + (app.meta_lead_id ? 'Meta form, entered by hand' : 'Entered by hand') + ' · ' + h(fmtDate(app.received_at)) + '</small></b></div>' : '<div class="crm-band-item"><span>Intake method</span><b>' + h(intakeLabel(app)) + '</b></div>') + '<div class="crm-band-item"><span>Attempt</span><b>#' + a.n + ' · ' + h(app.ref) + '</b></div></div>';

    const reached = {}; (p ? p.ms : []).filter(x => x.attempt_id === a.id).forEach(x => { reached[x.milestone] = x; });
    const tl = MS_ORDER.map(m => {
      const r = reached[m], cls = r ? (m === a.milestone && open ? 'is-now' : 'is-done') : 'is-todo';
      const exitIdx = a.exit_milestone ? MS_ORDER.indexOf(a.exit_milestone) : -1;
      const cls2 = !r && exitIdx >= 0 && MS_ORDER.indexOf(m) > exitIdx ? 'is-skip' : cls;
      let lbl = msLabel(m);
      if (m === 'first_conv' && a.wants_at) lbl += ' · driver wants to proceed';
      if (m === 'mvr_approved' && a.qualified_at) lbl += ' · VGN qualified';
      if (m === 'orientation' && a.appt_at) lbl += ' · ' + fmtDT(a.appt_at);
      return '<li class="crm-tl-row ' + cls2 + '"><span class="crm-tl-dot"></span><span class="crm-tl-date">' + (r ? h(fmtDate(r.at)) : 'Pending') + '</span><span class="crm-tl-lbl">' + h(lbl) + (r && r.by_name && r.by_name !== 'System' ? '<small>' + h(r.by_name) + '</small>' : '') + '</span></li>';
    }).join('') + (a.exit_at ? '<li class="crm-tl-row is-exit"><span class="crm-tl-dot"></span><span class="crm-tl-date">' + h(fmtDate(a.exit_at)) + '</span><span class="crm-tl-lbl">Attempt ended · ' + h(reasonLabel(a.exit_reason)) + '<small>decided by ' + h(a.exit_decided_by || '—') + ' · recorded by ' + h(a.exit_recorded_by || '—') + '</small></span></li>' : '');
    const acts = p ? p.acts : null, nOf = Object.fromEntries(atts.map(x => [x.id, x.n]));
    const hist = acts == null ? '<p class="crm-note">Loading…</p>' : acts.length
      ? '<ul class="crm-act">' + acts.map(x => '<li><span class="crm-act-when">' + h(fmtDT(x.at)) + '</span><span class="crm-act-what">' + h(x.body) + '<small>' + h(x.actor_name) + (atts.length > 1 ? ' · attempt #' + nOf[x.attempt_id] : '') + '</small></span></li>').join('') + '</ul>'
      : '<p class="crm-note">No history yet.</p>';
    let left = panel('v2-accent-blue', 'Recruiting timeline', 'Attempt #' + a.n, '<ul class="crm-tl">' + tl + '</ul>') + panel('v2-accent-cyan', 'Dated history', acts ? acts.length : null, hist);
    if (atts.length > 1) {
      left += panel('v2-accent-amber', 'Earlier attempts', atts.length - 1, atts.slice(0, -1).reverse().map(x =>
        '<div class="crm-kv"><span>Attempt #' + x.n + ' · ' + h(fmtDate(x.created_at)) + ' – ' + h(x.exit_at ? fmtDate(x.exit_at) : '…') + '<small class="crm-sub">owner ' + h(ownerName(x.exit_owner_id)) + ' · ended at ' + h(msShort(x.exit_milestone || x.milestone)) + (x.claimed_by ? ' · claimed back by ' + h(x.claimed_by) : '') + '</small></span><b>' + h(reasonLabel(x.exit_reason)) + '</b></div>').join(''));
    }

    let right = '';
    if (open) {
      const tasks = D.tasks.filter(t => t.attempt_id === a.id).sort((x, y) => T(x.due_at) - T(y.due_at));
      let b = '<h3 class="crm-next">' + h(nextAction(a)) + '</h3>';
      if (tasks.length) b += '<ul class="crm-tasks">' + tasks.map(t => '<li><span>' + h(t.label) + '<small>' + h(ownerName(t.owner_id)) + '</small></span>' + dueLabel(t) + '</li>').join('') + '</ul>';
      if (a.milestone === 'app_received') b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="call" data-id="' + h(a.id) + '">' + IC.phone + 'Log first call</button>';
      else if (a.milestone === 'first_conv') b += '<div class="crm-btnrow crm-mt"><button class="v2-btn-primary" type="button" data-crm-act="docs" data-id="' + h(a.id) + '">Request documents</button>' + (a.wants_at ? '' : '<button class="v2-btn-ghost" type="button" data-crm-act="wants" data-id="' + h(a.id) + '">Driver wants to proceed</button>') + '</div>';
      else if (a.milestone === 'docs_requested') b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="docs-in" data-id="' + h(a.id) + '">Record documents received</button><p class="crm-note crm-mt">Drivers send documents through IntelliApp, text or email. The CRM records the step only.</p>';
      else if (a.milestone === 'mvr_review') b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="mvr" data-id="' + h(a.id) + '">Record MVR decision</button>';
      else if (NEXT[a.milestone]) b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="step" data-id="' + h(a.id) + '">' + h(NEXT[a.milestone][1]) + '</button>'
        + (a.milestone === 'dt_scheduled' && a.test_scheduled_at ? '<p class="crm-note crm-mt">Test booked for ' + h(fmtDT(a.test_scheduled_at)) + '. The result reminder starts when you record it completed.</p>' : '');
      else if (a.milestone === 'orientation') b += '<p class="crm-ok crm-mt">Final milestone' + (a.appt_at ? ': ' + h(fmtDay(a.appt_at)) + ', ' + h(fmtTime(a.appt_at)) + ' at the yard' : '') + '.</p>';
      right += panel(tasks.some(t => T(t.due_at) < Date.now()) ? 'v2-accent-amber' : 'v2-accent-green', 'Next action', tasks.length ? tasks.length + ' open' : null, b);
    } else {
      let b = '<div class="crm-kv"><span>Ended</span><b>' + h(fmtDT(a.exit_at)) + '</b></div><div class="crm-kv"><span>Stage at exit</span><b>' + h(msShort(a.exit_milestone)) + '</b></div>'
        + '<div class="crm-kv"><span>Reason</span><b>' + h(reasonLabel(a.exit_reason)) + '</b></div><div class="crm-kv"><span>Decided by</span><b>' + h(a.exit_decided_by || '—') + '</b></div><div class="crm-kv"><span>Recorded by</span><b>' + h(a.exit_recorded_by || '—') + '</b></div>';
      if (a.status === 'closed') b += '<p class="crm-note crm-mt">Closed by VGN: no automatic return and no outreach.</p>';
      else if (a.claimed_by) b += '<p class="crm-note crm-mt">Claimed back by ' + h(a.claimed_by) + (a.claimed_at ? ' on ' + h(fmtDate(a.claimed_at)) : '') + '.</p>';
      else if (canClaim) b += '<p class="crm-ok crm-mt">Free to claim · ' + h((a.free_why || '').toLowerCase()) + (a.free_at ? ' (' + h(fmtDate(a.free_at)) + ')' : '') + '.</p><button class="v2-btn-primary" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">' + IC.claim + 'Claim lead</button>';
      else b += '<p class="crm-note crm-mt">Back in the free queue on ' + h(a.return_at ? fmtDate(a.return_at) : '—') + ' (day ' + h(D.settings.return_days || 30) + '), or as soon as the driver gets back in touch.</p><button class="v2-btn-ghost" type="button" data-crm-act="reply" data-id="' + h(a.id) + '">Driver got back in touch</button>';
      right += panel(a.status === 'closed' ? 'v2-accent-red' : 'v2-accent-amber', 'Attempt ended', null, b);
    }
    const cs = chan(d, 'sms'), ce = chan(d, 'email'), consents = p && p.consent ? p.consent : [];
    right += panel('v2-accent-cyan', 'Contact', null,
      '<div class="crm-kv"><span>Phone</span><b>' + h(fmtPhone(d.phone)) + (d.phone_bad ? ' ' + pill('red', 'Wrong number') : '') + '</b></div>'
      + '<div class="crm-kv"><span>Automated texts</span><span>' + pill(cs[0], cs[1]) + ' <button class="crm-link" type="button" data-crm-act="contact" data-id="' + h(d.id) + '" data-ch="sms">Change</button></span></div>'
      + '<div class="crm-kv"><span>Email' + (d.email ? '<small class="crm-sub">' + h(d.email) + '</small>' : '') + '</span><span>' + pill(ce[0], ce[1]) + ' <button class="crm-link" type="button" data-crm-act="contact" data-id="' + h(d.id) + '" data-ch="email">' + (d.email ? 'Change' : 'Add') + '</button></span></div>'
      + (consents.length ? '<details class="crm-mt"><summary class="crm-note">Consent history (' + consents.length + ')</summary><ul class="crm-act">' + consents.map(c => '<li><span class="crm-act-when">' + h(fmtDT(c.at)) + '</span><span class="crm-act-what">' + h((c.channel === 'sms' ? 'Texts' : 'Email') + ': ' + ({ consent: 'consent given', optin: 'opted back in', optout: 'opted out' }[c.change] || c.change)) + '<small>' + h(c.source) + ' · ' + h(c.by_name) + '</small></span></li>').join('') + '</ul></details>' : '')
      + '<p class="crm-note">Call and text from Google Voice as today, then log the result here.</p>'
      + (d.phone_bad ? '' : '<button class="crm-link" type="button" data-crm-act="fix-phone" data-id="' + h(d.id) + '">Change number</button>'));
    if (!open || D.msgs.some(m => m.driver_id === d.id)) {
      const os = outState(a), ms = D.msgs.filter(m => m.attempt_id === a.id).sort((x, y) => x.day - y.day || (x.channel > y.channel ? 1 : -1));
      const simOk = a.is_test && a.status === 'inactive' && !a.claimed_by && D.settings.outreach_mode === 'test';
      right += panel('v2-accent-blue', 'Inactive outreach', null,
        '<div class="crm-kv"><span>This attempt</span>' + pill(os[0], os[1]) + '</div>'
        + (ms.length ? '<ul class="crm-tasks">' + ms.map(m => { const st = MSG_ST[m.status] || ['gray', m.status]; return '<li><span>' + h(chName(m.channel, m.day)) + '<small>' + h(m.sent_at ? 'sent ' + fmtDT(m.sent_at) : 'due ' + fmtDT(m.due_at)) + (m.reason ? ' · ' + h(m.reason) : '') + '</small></span>' + pill(st[0], st[1]) + '</li>'; }).join('') + '</ul>'
          : '<p class="crm-note">' + (a.status === 'closed' ? 'Closed by VGN: never contacted automatically.' : open ? 'Only after an attempt ends.' : !a.is_test ? 'Real drivers get automated messages only once live sending exists (not yet).' : 'No messages scheduled.') + '</p>')
        + '<div class="crm-btnrow crm-mt"><button class="v2-btn-ghost" type="button" data-crm-act="out-preview" data-id="' + h(a.id) + '">Preview the messages</button>'
        + (simOk ? '<button class="v2-btn-ghost" type="button" data-crm-act="out-sim" data-kind="reply" data-id="' + h(a.id) + '">Simulate a reply</button><button class="v2-btn-ghost" type="button" data-crm-act="out-sim" data-kind="stop" data-id="' + h(a.id) + '">Simulate STOP</button>' : '') + '</div>');
    }
    right += panel('v2-accent-green', 'Driver wants to proceed', a.wants_at ? 'Recorded' : null,
      a.wants_at ? '<p class="crm-note">Recorded by ' + h(a.wants_by || '—') + ' on ' + h(fmtDate(a.wants_at)) + '. The <a href="#/crm/meta" data-crm-go="crm-meta">Meta feedback</a> page shows whether it may be shared (test mode: nothing reaches Meta).</p>'
        : '<p class="crm-note">Record it only after the driver hears the OTR lease position and agrees to continue, before screening.</p>');
    if (open) right += panel('v2-accent-red', 'Record an outcome', null, '<p class="crm-note">If this attempt ends, record who decided, the reason and the stage where it ended. A missed call alone never closes it.</p><button class="v2-btn-ghost crm-mt" type="button" data-crm-act="end" data-id="' + h(a.id) + '">End this attempt</button>');
    o += '<div class="crm-grid-2 crm-profile"><div class="crm-stack">' + left + '</div><div class="crm-stack">' + right + '</div></div>';
    return o;
  }
  async function loadProfile(driverId) {
    if (profileCache[driverId]) return profileCache[driverId];
    const ids = attemptsOf(driverId).map(a => a.id);
    const [acts, ms, consent] = await Promise.all([
      sb.from('crm_activities').select('id,attempt_id,at,actor_name,kind,body').eq('driver_id', driverId).order('at', { ascending: false }).limit(300),
      ids.length ? sb.from('crm_attempt_milestones').select('attempt_id,milestone,at,by_name').in('attempt_id', ids).order('at', { ascending: true }) : Promise.resolve({ data: [] }),
      sb.from('crm_consent_log').select('channel,change,source,at,by_name').eq('driver_id', driverId).order('at', { ascending: false }).limit(50),
    ]);
    if (acts.error || ms.error) throw (acts.error || ms.error);
    return (profileCache[driverId] = { acts: acts.data || [], ms: ms.data || [], consent: consent.error ? [] : (consent.data || []) });
  }

  /* ════════════════════════ FREE LEADS ════════════════════════ */
  function freeLeads() {
    const list = freeList(), unclaimed = unclaimedList();
    let o = head('Free leads', 'New leads nobody owns yet, and drivers whose attempt ended who are ready again (they got back in touch, or ' + h(D.settings.return_days || 30) + ' days passed). Carl or Ray can claim.');
    o += testBanner();
    o += '<section class="v2-table-card crm-newsec' + (unclaimed.length ? ' has-new' : '') + '"><div class="crm-block-head"><h2>New, waiting for an owner</h2><span class="crm-note">' + plural(unclaimed.length, 'lead') + ' · newest first</span></div>'
      + '<div class="crm-newlist">' + (unclaimed.map(a => newLeadRow(a, 'free')).join('') || '<p class="crm-note">Every new lead has an owner.</p>') + '</div>'
      + '<div class="crm-foot"><b>First to claim owns the lead.</b> If Carl and Ray click at the same moment, one wins and the other is told who did. The lead keeps its source and history.</div></section>';
    let rows = list.map(a => {
      const d = D.drv[a.driver_id], app = appOfAtt(a);
      return '<tr><td><a class="crm-a" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="free">' + whoCell(d, h(app.source) + ' · ' + h(app.ref)) + '</a></td>'
        + '<td>' + h(a.free_why || '—') + '<small class="crm-sub">' + h(a.free_at ? fmtDT(a.free_at) : '') + '</small></td>'
        + '<td>' + h(reasonLabel(a.exit_reason)) + '<small class="crm-sub">at ' + h(msShort(a.exit_milestone)) + ', ' + h(fmtDate(a.exit_at)) + '</small></td>'
        + '<td><span class="crm-mlabel">Prior owner: </span>' + h(ownerName(a.exit_owner_id)) + '</td>'
        + '<td class="crm-actions-cell"><button class="crm-btn-soft" type="button" data-crm-act="claim" data-id="' + h(a.id) + '">' + IC.claim + 'Claim lead</button></td></tr>';
    }).join('') || '<tr><td colspan="5" class="crm-empty">No free leads right now. Use “Driver got back in touch” on an inactive driver’s profile to release one early.</td></tr>';
    o += '<section class="v2-table-card crm-mt2"><div class="crm-block-head"><h2>Returning drivers</h2><span class="crm-note">' + plural(list.length, 'driver') + '</span></div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Driver</th><th>Why available</th><th>Previous outcome</th><th>Prior owner</th><th>Action</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      + '<div class="crm-foot"><b>Claiming starts a new recruiting attempt.</b> The original source, the earlier attempt and its history stay on the profile. If Carl and Ray click at the same moment, one wins and the other is told who did.</div></section>';
    return o;
  }

  /* ════════════════════════ RECRUITING REPORTS ════════════════════════ */
  // Numbers come from the database report functions (026_crm_reports) so the
  // definitions live in one place. Each count carries the ids behind it; clicking
  // a count lists exactly those drivers.
  const R = { tab: 'losses', week: null, owner: 'team', range: '4w', intake: 'all', pick: null, cache: {}, loading: {} };
  const WDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  function weekStart(t) { const wd = new Date(t).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short' }); return addDays(dayStart(t), -WDAYS.indexOf(wd), 0, 0); }
  function isoDay(t) { const p = ctParts(t), z = n => String(n).padStart(2, '0'); return p.y + '-' + z(p.m) + '-' + z(p.d); }
  function repRange() {
    const ws = weekStart(Date.now()), to = isoDay(addDays(ws, 6, 12, 0));
    const from = R.range === '1w' ? isoDay(ws) : R.range === '4w' ? isoDay(addDays(ws, -21, 12, 0)) : R.range === '13w' ? isoDay(addDays(ws, -84, 12, 0)) : '2026-11-01';
    return { from, to };
  }
  function repArgs() {
    const owner = R.owner === 'team' ? null : R.owner;
    if (R.tab === 'losses') { const ws = R.week; return ['crm_report_losses', { p_from: isoDay(ws), p_to: isoDay(addDays(ws, 6, 12, 0)), p_owner: owner }]; }
    if (R.tab === 'waiting') return ['crm_report_waiting', { p_owner: owner }];
    const rg = repRange();
    if (R.tab === 'conversion') return ['crm_report_conversion', { p_from: rg.from, p_to: rg.to, p_cutoff: new Date().toISOString(), p_owner: owner }];
    return ['crm_report_sources', { p_from: rg.from, p_to: rg.to, p_intake: R.intake === 'all' ? null : R.intake, p_cutoff: new Date().toISOString() }];
  }
  const repKey = () => { const [fn, a] = repArgs(); const b = Object.assign({}, a); delete b.p_cutoff; return fn + JSON.stringify(b); };
  async function fetchRep(force) {
    const key = repKey(); if (!force && (R.cache[key] || R.loading[key])) return;
    R.loading[key] = true;
    const [fn, args] = repArgs();
    const { data, error } = await sb.rpc(fn, args);
    R.loading[key] = false;
    R.cache[key] = error ? { error: error.message || 'Could not load the report.' } : data;
    if (_page === 'crm-reports') draw();
  }
  const pct = (n, d) => d ? Math.round(100 * n / d) + '%' : '—';
  const num = (n, pick, extra) => '<button type="button" class="crm-num' + (R.pick && R.pick.id === pick ? ' is-on' : '') + '" data-crm-act="rep-pick" data-v="' + h(pick) + '"' + (extra || '') + '>' + n + '</button>';
  function repNowPill(row) {
    return row.now === 'closed' ? pill('red', 'Closed') : row.now === 'returned' ? pill('blue', 'Returned · ' + (row.claimed_by || '')) : row.now === 'free' ? pill('green', 'Free lead') : pill('amber', 'Returns ' + (row.return_at ? fmtDate(row.return_at) : '—'));
  }
  function reports() {
    if (R.week == null) R.week = weekStart(Date.now());
    const names = D.team.filter(t => t.active).map(t => t.display_name).sort();
    const ownerSeg = seg('rep-owner', [['team', 'Whole team']].concat(names.map(n => [n, n])), R.owner);
    let o = head('Recruiting reports', 'Same records as the desk and the board · Chicago time');
    o += '<div class="crm-tabs" role="tablist">' + [['losses', 'Weekly losses'], ['waiting', 'Waiting now'], ['conversion', 'Stage conversion'], ['sources', 'Sources']].map(t =>
      '<button type="button" role="tab" aria-selected="' + (R.tab === t[0]) + '" class="' + (R.tab === t[0] ? 'is-on' : '') + '" data-crm-act="rep-tab" data-v="' + t[0] + '">' + t[1] + '</button>').join('') + '</div>';
    if (R.tab === 'losses') {
      const we = addDays(R.week, 6, 12, 0);
      o += '<div class="crm-toolbar"><button class="v2-btn-ghost" type="button" data-crm-act="rep-week" data-v="-1">‹ Previous</button><b class="crm-week">' + h(fmtDate(R.week)) + ' – ' + h(fmtDate(we)) + ', ' + ctParts(R.week).y + '</b>'
        + '<button class="v2-btn-ghost" type="button" data-crm-act="rep-week" data-v="1"' + (addDays(R.week, 7, 0, 0) > Date.now() ? ' disabled' : '') + '>Next ›</button>'
        + (we > Date.now() ? pill('amber', 'Week in progress') : '') + '<span class="crm-pb-gap"></span>' + ownerSeg + '</div>';
    } else if (R.tab === 'waiting') {
      o += '<div class="crm-toolbar"><span class="crm-note">Open attempts right now, by exact milestone. Overdue = a document follow-up, drug-test check or promised callback past its time.</span><span class="crm-pb-gap"></span>' + ownerSeg + '</div>';
    } else {
      const rg = repRange();
      o += '<div class="crm-toolbar"><span class="crm-pb-lbl">Applications received</span>' + seg('rep-range', [['1w', 'This week'], ['4w', 'Last 4 weeks'], ['13w', 'Last 13 weeks'], ['all', 'All']], R.range)
        + (R.tab === 'sources' ? '<span class="crm-pb-lbl">Intake</span>' + seg('rep-intake', [['all', 'All'], ['form', 'FleetGuards form'], ['manual', 'Manual']], R.intake) : '<span class="crm-pb-gap"></span>' + ownerSeg)
        + '</div><p class="crm-note">' + h(fmtDate(T(rg.from + 'T12:00:00Z'))) + ' – ' + h(fmtDate(T(rg.to + 'T12:00:00Z'))) + ' (Chicago dates) · as of ' + h(fmtDT(Date.now())) + '</p>';
    }
    const data = R.cache[repKey()];
    if (!data) { fetchRep(); return o + '<p class="crm-note crm-mt">Loading…</p>'; }
    if (data.error) return o + '<div class="crm-banner is-bad"><b>Could not load the report.</b> ' + h(data.error) + '</div>';
    o += R.tab === 'losses' ? repLosses(data) : R.tab === 'waiting' ? repWaiting(data) : R.tab === 'conversion' ? repConversion(data) : repSources(data);
    return o + repPickList(data);
  }
  function repLosses(L) {
    const total = L.total;
    let o = '<div class="crm-tiles crm-tiles-3">' + tile('v2-accent-amber', total, 'Attempts ended', 'Across ' + plural(L.by_stage.length, 'milestone'), true)
      + tile('v2-accent-blue', L.eligible, 'Eligible to return', 'Inactive for this attempt') + tile('v2-accent-red', L.closed, 'Closed by VGN', 'Qualification or MVR decision') + '</div>';
    const max = Math.max(1, ...L.by_stage.map(s => s.count));
    const bars = L.by_stage.map(s => '<div class="crm-bar-row"><span>' + h(msShort(s.key)) + '</span><span class="crm-bar"><span class="crm-bar-fill" style="width:' + (100 * s.count / max) + '%"></span></span>'
      + num(s.count, 'stage|' + s.key) + '<small>' + s.count + ' of ' + total + ' · ' + pct(s.count, total) + '</small></div>').join('') || '<p class="crm-note">No attempts ended in this week.</p>';
    const list = (arr, lbl, path) => arr.map(x => '<div class="crm-kv"><span>' + h(lbl(x.key)) + '</span>' + num(x.count, path + '|' + x.key) + '</div>').join('') || '<p class="crm-note">—</p>';
    o += '<div class="crm-grid-2"><div class="crm-stack">' + panel('v2-accent-amber', 'Where attempts ended', null, '<p class="crm-note">Share = exits at that milestone ÷ all ' + total + ' exits this week. Click a number to see the drivers.</p>' + bars) + '</div>'
      + '<div class="crm-stack">' + panel('v2-accent-blue', 'Recorded reasons', null, list(L.by_reason, reasonLabel, 'reason')) + panel('v2-accent-cyan', 'Who decided', null, list(L.by_decider, k => k || 'Unknown', 'decider')) + '</div></div>';
    o += '<p class="crm-note crm-mt">Counted by exit date (Chicago time, Monday–Sunday)' + (L.owner ? ', owner at exit: ' + h(L.owner) : '') + '. A driver who later returns stays counted here; the new attempt is separate.</p>';
    return o;
  }
  function repWaiting(W) {
    let o = '<div class="crm-tiles crm-tiles-3">' + tile('v2-accent-cyan', num(W.total, 'all|'), 'Open attempts', 'Right now', true) + tile(W.overdue_total ? 'v2-accent-amber' : 'v2-accent-green', num(W.overdue_total, 'overdue|'), 'With overdue work', 'Past the follow-up time') + '</div>';
    const rows = W.by_milestone.map(m => '<tr><td>' + h(stageOf(m.key).label) + '</td><td><b>' + h(msShort(m.key)) + '</b></td><td>' + num(m.count, 'ms|' + m.key) + '</td><td>' + h(fmtAge(Date.now() - T(m.oldest))) + '</td><td>' + (m.overdue ? num(m.overdue, 'msov|' + m.key, ' data-tone="late"') : '<span class="crm-note">0</span>') + '</td></tr>').join('')
      || '<tr><td colspan="5" class="crm-empty">No open attempts.</td></tr>';
    return o + '<section class="v2-table-card"><div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Stage</th><th>Milestone</th><th>Drivers</th><th>Longest wait</th><th>Overdue</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
  }
  function repConversion(C) {
    const rows = C.rows.map((r, i) => {
      const last = i === C.rows.length - 1;
      return '<tr><td>' + h(stageOf(r.key).label) + '</td><td><b>' + h(msShort(r.key)) + '</b></td><td>' + num(r.entered, 'cv|' + r.key + '|entered') + '</td><td>' + (last ? '—' : num(r.progressed, 'cv|' + r.key + '|progressed')) + '</td><td>' + num(r.exited, 'cv|' + r.key + '|exited') + '</td><td>' + num(r.waiting, 'cv|' + r.key + '|waiting') + '</td>'
        + '<td>' + (last ? '<span class="crm-note">final</span>' : r.entered ? '<b>' + r.progressed + ' of ' + r.entered + '</b> <span class="crm-note">(' + pct(r.progressed, r.entered) + ')</span>' : '<span class="crm-note">— (0 entered)</span>') + '</td></tr>';
    }).join('');
    return '<p class="crm-note">Cohort: ' + plural(C.cohort, 'attempt') + ' whose “Application received” falls in the range. Conversion = moved to the next step ÷ entered. “Still waiting” is as of now.</p>'
      + '<section class="v2-table-card"><div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Stage</th><th>Milestone</th><th>Entered</th><th>Moved on</th><th>Left here</th><th>Still waiting</th><th>Conversion</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
  }
  function repSources(Sx) {
    const cols = [['first_conv', 'First conversation'], ['wants', 'Wants to proceed'], ['qualified', 'VGN qualified'], ['orientation', 'Orientation scheduled']];
    const rows = Sx.rows.map(r => '<tr><td><b>' + h(r.key) + '</b></td><td>' + num(r.applications, 'src|' + r.key + '|applications') + '</td>'
      + cols.map(c => '<td>' + num(r[c[0]], 'src|' + r.key + '|' + c[0]) + ' <span class="crm-note">' + pct(r[c[0]], r.applications) + '</span></td>').join('')
      + '<td>' + (r.in_progress ? num(r.in_progress, 'src|' + r.key + '|in_progress') : '<span class="crm-note">0</span>') + '</td></tr>').join('')
      || '<tr><td colspan="7" class="crm-empty">No applications in this range.</td></tr>';
    return '<p class="crm-note">Distinct applications by original source. A returning driver is never counted as a new application. Rates use the source’s applications; “—” when there are none. “Still in progress” drivers can still move these numbers.</p>'
      + '<section class="v2-table-card"><div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Original source</th><th>Applications</th>' + cols.map(c => '<th>' + c[1] + '</th>').join('') + '<th>Still in progress</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
  }
  function repPickIds(data) {
    if (!R.pick) return null;
    const [path, key, bucket] = R.pick.id.split('|');
    if (R.tab === 'losses') { const arr = path === 'stage' ? data.by_stage : path === 'reason' ? data.by_reason : data.by_decider; const x = arr.find(e => String(e.key) === key); return { kind: 'attempt', ids: x ? x.ids : [] }; }
    if (R.tab === 'waiting') {
      if (path === 'all') return { kind: 'attempt', ids: data.rows.map(r => r.attempt_id) };
      if (path === 'overdue') return { kind: 'attempt', ids: data.rows.filter(r => r.overdue.length).map(r => r.attempt_id) };
      const m = data.by_milestone.find(e => e.key === key); return { kind: 'attempt', ids: m ? (path === 'msov' ? m.overdue_ids : m.ids) : [] };
    }
    if (R.tab === 'conversion') { const r = data.rows.find(e => e.key === key); return { kind: 'attempt', ids: r ? r.ids[bucket] : [] }; }
    const r = data.rows.find(e => e.key === key); return { kind: 'app', ids: r ? r.ids[bucket] : [] };
  }
  function repPickList(data) {
    const p = repPickIds(data); if (!p) return '';
    const set = new Set(p.ids);
    let atts = p.kind === 'attempt' ? D.attempts.filter(a => set.has(a.id))
      : D.apps.filter(a => set.has(a.id)).map(ap => D.attempts.filter(a => a.application_id === ap.id).sort((x, y) => y.n - x.n)[0]).filter(Boolean);
    const lossRow = R.tab === 'losses' ? Object.fromEntries(data.rows.map(r => [r.attempt_id, r])) : null;
    const waitRow = R.tab === 'waiting' ? Object.fromEntries(data.rows.map(r => [r.attempt_id, r])) : null;
    let head2, rows;
    if (lossRow) {
      head2 = '<th>Driver</th><th>Stage at exit</th><th>Reason</th><th>Decided by</th><th>Recorded by</th><th>Owner at exit</th><th>Exit date</th><th>Now</th>';
      rows = p.ids.map(id => lossRow[id]).filter(Boolean).map(r => '<tr data-crm-driver="' + h(r.driver_id) + '" data-from="reports" tabindex="0"><td><b>' + h(r.name) + '</b></td><td>' + h(msShort(r.stage)) + '</td><td>' + h(reasonLabel(r.reason)) + '</td><td>' + h(r.decided_by || '—') + '</td><td>' + h(r.recorded_by || '—') + '</td><td>' + h(r.owner_at_exit || '—') + '</td><td>' + h(fmtDate(r.exit_at)) + '</td><td>' + repNowPill(r) + '</td></tr>').join('');
    } else if (waitRow) {
      head2 = '<th>Driver</th><th>Milestone</th><th>Owner</th><th>In this step</th><th>Next</th>';
      rows = p.ids.map(id => waitRow[id]).filter(Boolean).map(r => '<tr data-crm-driver="' + h(r.driver_id) + '" data-from="reports" tabindex="0"><td><b>' + h(r.name) + '</b>' + (r.n > 1 ? ' <small class="crm-sub">attempt #' + r.n + '</small>' : '') + '</td><td>' + h(msShort(r.milestone)) + '</td><td>' + h(r.owner || 'Unassigned') + '</td><td>' + h(fmtAge(Date.now() - T(r.since))) + '</td><td>' + (r.next_due ? h(r.next_label) + ' · ' + (T(r.next_due) < Date.now() ? '<span class="crm-due is-late">overdue</span>' : h(fmtDT(r.next_due))) : '<span class="crm-note">—</span>') + '</td></tr>').join('');
    } else {
      head2 = '<th>Driver</th><th>Source</th><th>Status now</th><th>Owner</th>';
      rows = atts.map(a => { const d = D.drv[a.driver_id], s = attStatus(a); return '<tr data-crm-driver="' + h(d.id) + '" data-from="reports" tabindex="0"><td><b>' + h(d.full_name) + '</b></td><td>' + h(appOfAtt(a).source) + '</td><td>' + pill(s[0], s[1]) + '</td><td>' + h(ownerName(a.status === 'open' ? a.owner_id : a.exit_owner_id)) + '</td></tr>'; }).join('');
    }
    return '<section class="v2-table-card crm-mt2"><div class="crm-block-head"><h2>Drivers behind the number</h2><span class="crm-note">' + plural(p.ids.length, 'driver') + ' · <button type="button" class="crm-link" data-crm-act="rep-pick" data-v="">close</button></span></div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr>' + head2 + '</tr></thead><tbody>' + (rows || '<tr><td colspan="8" class="crm-empty">Nobody.</td></tr>') + '</tbody></table></div></section>';
  }

  /* ════════════════════════ INACTIVE OUTREACH (Phase 5, test mode) ════════════════════════ */
  function cadenceText(s) { return (s.outreach_cadence || []).map(c => chName(c.ch, c.day)).join(' · ') || '—'; }
  function hoursText(s) { return (s.outreach_hour_from != null ? s.outreach_hour_from : 9) + ':00–' + (s.outreach_hour_to != null ? s.outreach_hour_to : 18) + ':00 Chicago time'; }
  function outreachBanner(s) {
    return (s.outreach_mode === 'test'
      ? '<div class="crm-banner is-test"><b>Test mode.</b> A stand-in sender marks messages “sent (test)”. No text or email reaches anyone, and only TEST records take part. Real drivers wait for live sending.</div>'
      : '<div class="crm-banner"><b>Outreach is off.</b> Nothing is scheduled or sent. ' + (isAdminNow() ? 'Switch it to test mode in <a href="#/crm/settings" data-crm-go="crm-settings">CRM settings</a>.' : 'An admin can switch it to test mode.') + '</div>');
  }
  function outreach() {
    const s = D.settings, now = Date.now();
    const inact = D.attempts.filter(a => a.status === 'inactive' && !a.claimed_by).sort((a, b) => T(b.exit_at) - T(a.exit_at));
    const enrolled = D.attempts.filter(a => a.outreach_state === 'enrolled' && a.status === 'inactive' && !a.claimed_by).length;
    const next7 = D.msgs.filter(m => m.status === 'scheduled' && T(m.due_at) < now + 7 * DAY).length;
    const sent30 = D.msgs.filter(m => m.status === 'sent_test' && m.sent_at && T(m.sent_at) > now - 30 * DAY).length;
    const cancel30 = D.msgs.filter(m => m.status === 'suppressed' && T(m.due_at) > now - 30 * DAY).length;
    let o = head('Inactive outreach', 'Automatic texts and emails to drivers whose attempt ended (never VGN-closed), until they reply, get claimed or opt out.',
      isAdminNow() && s.outreach_mode === 'test' ? '<button class="v2-btn-ghost" type="button" data-crm-act="out-tick">Run the job now</button>' : '');
    o += outreachBanner(s);
    o += '<div class="crm-tiles">' + tile('v2-accent-blue', enrolled, 'In a sequence', 'TEST records only', true) + tile('v2-accent-cyan', next7, 'Scheduled', 'Next 7 days')
      + tile('v2-accent-green', sent30, 'Sent (test)', 'Last 30 days') + tile('v2-accent-amber', cancel30, 'Cancelled', 'Reply, claim, opt-out…') + '</div>';
    const rows = inact.map(a => {
      const d = D.drv[a.driver_id], os = outState(a), cs = chan(d, 'sms'), ce = chan(d, 'email');
      const nx = D.msgs.filter(m => m.attempt_id === a.id && m.status === 'scheduled').sort((x, y) => T(x.due_at) - T(y.due_at))[0];
      return '<tr data-crm-driver="' + h(d.id) + '" data-from="outreach" tabindex="0"><td>' + whoCell(d, h(reasonLabel(a.exit_reason)) + ' · ended ' + h(fmtDate(a.exit_at))) + '</td><td>' + pill(os[0], os[1]) + '</td>'
        + '<td>' + pill(cs[0], cs[1]) + '</td><td>' + pill(ce[0], ce[1]) + '</td><td>' + (nx ? h(chName(nx.channel, nx.day)) + '<small class="crm-sub">' + h(fmtDT(nx.due_at)) + '</small>' : '<span class="crm-note">—</span>') + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="crm-empty">No inactive drivers right now.</td></tr>';
    o += '<section class="v2-table-card"><div class="crm-block-head"><h2>Inactive drivers</h2><span class="crm-note">' + plural(inact.length, 'driver') + ' · not claimed back</span></div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Driver</th><th>Outreach</th><th>Texts</th><th>Email</th><th>Next message</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
    const f = S.outFilter || 'all';
    const log = D.msgs.filter(m => f === 'all' || m.status === f).slice().sort((x, y) => T(y.sent_at || y.due_at) - T(x.sent_at || x.due_at)).slice(0, 100);
    const lrows = log.map(m => {
      const d = D.drv[m.driver_id], st = MSG_ST[m.status] || ['gray', m.status];
      return '<tr data-crm-driver="' + h(m.driver_id) + '" data-from="outreach" tabindex="0"><td>' + h(fmtDT(m.sent_at || m.due_at)) + '<small class="crm-sub">' + (m.sent_at ? 'sent' : 'due') + '</small></td><td><b>' + h(d ? d.full_name : '—') + '</b>' + testTag(d) + '</td><td>' + h(chName(m.channel, m.day)) + '</td><td>' + pill(st[0], st[1]) + (m.reason ? '<small class="crm-sub">' + h(m.reason) + '</small>' : '') + '</td><td>' + h(m.provider === 'fake' ? 'Stand-in (test)' : m.provider || '—') + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="crm-empty">No messages yet.</td></tr>';
    o += '<section class="v2-table-card crm-mt2"><div class="crm-block-head"><h2>Delivery log</h2>' + seg('out-filter', [['all', 'All'], ['scheduled', 'Scheduled'], ['sent_test', 'Sent (test)'], ['suppressed', 'Cancelled']], f) + '</div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>When</th><th>Driver</th><th>Message</th><th>Status</th><th>Sender</th></tr></thead><tbody>' + lrows + '</tbody></table></div>'
      + '<div class="crm-foot"><b>Checked again right before each message.</b> A reply, a claim, a new attempt, an opt-out, a wrong number or VGN closing the driver cancels what is still queued. Each message has one fixed key, so a repeat run never sends it twice.</div></section>';
    o += '<div class="crm-grid-even crm-mt2">' + panel('v2-accent-blue', 'How the sequence works', null,
        '<div class="crm-kv"><span>Cadence after the attempt ends</span><b>' + h(cadenceText(s)) + '</b></div><div class="crm-kv"><span>Sending hours</span><b>' + h(hoursText(s)) + '</b></div>'
        + '<div class="crm-kv"><span>Day ' + h(s.return_days || 30) + '</span><b>Back in the free queue</b></div>'
        + '<p class="crm-note crm-mt">Texts need written consent; email needs an address and consent. Every consent and opt-out is stored with its source, who recorded it and when. A message that missed its day is cancelled, not sent late.</p>')
      + panel('v2-accent-amber', 'Before real messages can go', null,
        '<ul class="crm-ol"><li>A business SMS provider with A2P 10DLC registration. Never the Google Voice line.</li><li>An email provider with VGN’s sending domain.</li><li>VGN approves the message wording (shown in “Preview the messages” on a profile).</li><li>A separate go-ahead. Live sending cannot be switched on from this screen.</li></ul>')
      + '</div>';
    return o;
  }

  /* ════════════════════════ META FEEDBACK (Phase 5, test mode) ════════════════════════ */
  const M = { list: null, loading: false, err: null };
  async function loadMeta() {
    if (M.loading) return; M.loading = true;
    const { data, error } = await sb.rpc('crm_meta_list');
    M.loading = false; M.err = error ? (error.message || 'Could not load.') : null; M.list = error ? [] : (data || []);
    if (_page === 'crm-meta') draw();
  }
  function metaPage() {
    const s = D.settings;
    let o = head('Meta feedback', 'Tells Meta which ad leads became “Driver wants to proceed”, so ads find more drivers like them. Screening, MVR and VGN qualification are never shared.');
    o += s.meta_mode === 'test'
      ? '<div class="crm-banner is-test"><b>Test mode.</b> “Send (test)” checks the event and records a stand-in receipt. Nothing reaches Meta.</div>'
      : '<div class="crm-banner"><b>Meta feedback is off.</b> Events are still recorded, but nothing can be sent, not even as a test.</div>';
    if (M.list == null) { loadMeta(); return o + '<p class="crm-note">Loading…</p>'; }
    if (M.err) return o + '<div class="crm-banner is-bad"><b>Could not load events.</b> ' + h(M.err) + '</div>';
    const cnt = k => M.list.filter(e => e.eligibility && e.eligibility.code === k).length;
    o += '<div class="crm-tiles">' + tile('v2-accent-green', cnt('ready'), 'Ready to share', 'Permission + match data', true)
      + tile('v2-accent-amber', cnt('withheld') + cnt('needs_match'), 'Held back', 'Permission or match data missing')
      + tile('v2-accent-blue', cnt('internal'), 'Internal only', 'Job boards, phone, referrals')
      + tile('v2-accent-cyan', M.list.filter(e => e.delivery === 'accepted_test').length, 'Accepted (test)', 'Stand-in receipts') + '</div>';
    const rows = M.list.map(e => {
      const el = e.eligibility || {}, dv = DELIV[e.delivery] || ['gray', e.delivery], ready = el.code === 'ready';
      const btns = (ready && e.delivery !== 'accepted_test' && s.meta_mode === 'test' ? '<button class="crm-btn-soft" type="button" data-crm-act="meta-send" data-id="' + h(e.id) + '">Send (test)</button><button class="crm-link" type="button" data-crm-act="meta-send" data-fail="1" data-id="' + h(e.id) + '">Simulate a failure</button>' : '')
        + '<button class="crm-link" type="button" data-crm-act="meta-payload" data-id="' + h(e.id) + '">' + (el.code === 'internal' ? 'Fields (never sent)' : 'Fields to be sent') + '</button>';
      return '<tr><td><a class="crm-a" href="' + profileHref(e.driver_id) + '" data-crm-driver="' + h(e.driver_id) + '" data-from="meta"><b>' + h(e.driver) + '</b></a><small class="crm-sub">' + h(e.ref) + ' · ' + h(e.source) + ' · ' + h(e.intake === 'form' ? 'website' : 'manual') + '</small></td>'
        + '<td>' + h(e.event_type === 'Lead' ? 'Lead (Instant Form)' : 'Driver wants to proceed') + '<small class="crm-sub">' + h(fmtDT(e.event_time)) + '</small></td>'
        + '<td>' + pill(ELIG[el.code] || 'gray', el.code === 'ready' ? 'Ready' : el.code === 'internal' ? 'Internal only' : el.code === 'needs_match' ? 'Needs match data' : 'Withheld') + '<small class="crm-sub">' + h(el.label || '') + '</small></td>'
        + '<td>' + pill(dv[0], dv[1]) + (e.tries ? '<small class="crm-sub">' + (e.tries + (e.tries === 1 ? ' try' : ' tries')) + (e.last_error ? ' · ' + h(e.last_error) : '') + (e.test_receipt ? ' · ' + h(e.test_receipt) : '') + '</small>' : '') + '</td>'
        + '<td class="crm-actions-cell">' + btns + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="crm-empty">No events yet. One appears when a recruiter records “Driver wants to proceed”, or when a Meta Instant Form lead is added with its lead ID.</td></tr>';
    o += '<section class="v2-table-card"><div class="crm-block-head"><h2>Events</h2><span class="crm-note">One per application and event type. The event ID never changes, so a retry cannot count twice.</span></div>'
      + '<div class="v2-table-wrap"><table class="v2-table crm-table"><thead><tr><th>Driver</th><th>Event</th><th>May it be shared?</th><th>Delivery</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
    o += '<div class="crm-grid-even crm-mt2">' + panel('v2-accent-blue', 'What may leave, and when', null,
        '<div class="crm-set"><h3>Only these fields</h3><p>Event name, time and ID; the phone number as a one-way SHA-256 hash; the Meta click/browser ID or Instant Form lead ID. Never the name, the plain phone, notes, screening, MVR or qualification.</p></div>'
        + '<div class="crm-set"><h3>Meta Instant Form leads</h3><p>Shared, matched by the lead ID entered with the lead.</p></div>'
        + '<div class="crm-set"><h3>Website applications</h3><p>' + (s.meta_share_website ? pill('green', 'VGN confirmed') : pill('amber', 'Waiting for VGN')) + ' Shared only after VGN confirms the site’s privacy notice covers it, and only with a Meta click or browser ID.</p></div>'
        + '<div class="crm-set"><h3>Indeed, Craigslist, phone, referrals</h3><p>Recorded for VGN’s own reports. Never sent to Meta.</p></div>')
      + panel('v2-accent-amber', 'Still to check with real data', null,
        '<div class="crm-kv"><span>Real receipt from Meta</span>' + pill('amber', 'Pending') + '</div><div class="crm-kv"><span>Match quality in Events Manager</span>' + pill('amber', 'Pending') + '</div><div class="crm-kv"><span>Ad optimisation on this signal</span>' + pill('amber', 'Pending') + '</div>'
        + '<p class="crm-note crm-mt">These need VGN’s Meta dataset ID and a Conversions API token stored on the server, a small sender, and a separate go-ahead. Live sending cannot be switched on from this screen.</p>')
      + '</div>';
    return o;
  }

  function settings() {
    const s = D.settings, admin = typeof isAdmin === 'function' && isAdmin();
    const mode = { off: ['gray', 'Off'], test_only: ['amber', 'Test leads only'], all: ['green', 'All website applications'] }[s.intake_mode] || ['gray', s.intake_mode];
    const assign = { pref_ray: 'Driver’s choice; “Either” goes to Ray', pref_rr: 'Driver’s choice; “Either” alternates Carl/Ray', claim: 'Nobody — first to claim' };
    const team = D.team.map(t => '<div class="crm-kv"><span>' + h(t.display_name) + '</span>' + (t.active ? pill('green', 'Active') : pill('gray', 'Inactive')) + '</div>').join('') || '<p class="crm-note">No recruiters on the list yet.</p>';
    let o = head('CRM settings', 'Recruiting defaults and integration status');
    o += '<div class="crm-grid-even">'
      + panel('v2-accent-blue', 'Recruiting', null,
        '<div class="crm-set"><h3>Who can open the CRM</h3><p>Admins, plus the recruiting team below. Recruiters get only the CRM, Driver Leads, Calendar, Reports and a read-only Safety Log. Other dispatchers do not see it.</p>' + team + '</div>'
        + '<div class="crm-set"><h3>New website lead owner</h3>' + (admin
          ? '<select class="v2-select" data-crm-change="assign" aria-label="New website lead owner">' + Object.keys(assign).map(k => '<option value="' + k + '"' + (k === s.assign_mode ? ' selected' : '') + '>' + h(assign[k]) + '</option>').join('') + '</select>'
          : '<p>' + h(assign[s.assign_mode] || s.assign_mode) + '</p>') + ' ' + pill('green', 'Decided Dec 4') + '</div>'
        + '<div class="crm-set"><h3>Working timezone</h3><p>' + h(s.timezone || TZ) + ': callbacks, next-day reminders and reports.</p></div>'
        + '<div class="crm-set"><h3>Reminders and returns</h3><p>Documents: next day at ' + h(s.doc_reminder_hour) + ':00 if still missing. Drug-test result: '
        + h(s.test_result_hours || 48) + ' hours after the test was completed. An ended (not VGN-closed) attempt returns to the free queue on day ' + h(s.return_days || 30) + ', or as soon as the driver gets back in touch.</p></div>')
      + panel('v2-accent-amber', 'Integrations', null,
        '<div class="crm-set"><h3>Website intake</h3>' + pill(mode[0], mode[1]) + (s.test_mode ? ' ' + pill('amber', 'Test mode on') : '') + '</div>'
        + '<div class="crm-set"><h3>Phone</h3><p>Google Voice for recruiter calls and Ray’s new-lead texts, unchanged.</p></div>'
        + '<div class="crm-set"><h3>Inactive outreach</h3>' + (admin
          ? '<select class="v2-select" data-crm-change="outreach_mode" aria-label="Inactive outreach">' + [['off', 'Off'], ['test', 'Test mode: stand-in sender, TEST records only']].map(x => '<option value="' + x[0] + '"' + (x[0] === s.outreach_mode ? ' selected' : '') + '>' + h(x[1]) + '</option>').join('') + '</select>'
          : '<p>' + pill(s.outreach_mode === 'test' ? 'amber' : 'gray', s.outreach_mode === 'test' ? 'Test mode' : 'Off') + '</p>')
        + '<p>' + h(cadenceText(s)) + ', between ' + h(hoursText(s)) + '. Live sending: not available. It needs a business SMS provider with A2P 10DLC registration, an email provider, approved wording and a separate go-ahead.</p></div>'
        + '<div class="crm-set"><h3>Meta feedback</h3>' + (admin
          ? '<select class="v2-select" data-crm-change="meta_mode" aria-label="Meta feedback">' + [['off', 'Off'], ['test', 'Test mode: stand-in receipts']].map(x => '<option value="' + x[0] + '"' + (x[0] === s.meta_mode ? ' selected' : '') + '>' + h(x[1]) + '</option>').join('') + '</select>'
            + '<label class="crm-check crm-mt"><input type="checkbox" data-crm-change="meta_share_website"' + (s.meta_share_website ? ' checked' : '') + '/> VGN confirmed the website’s privacy notice allows sharing application events with Meta</label>'
          : '<p>' + pill(s.meta_mode === 'test' ? 'amber' : 'gray', s.meta_mode === 'test' ? 'Test mode' : 'Off') + ' ' + (s.meta_share_website ? pill('green', 'Website sharing confirmed') : pill('gray', 'Website sharing not confirmed')) + '</p>')
        + '<p>Live sending: not available. It needs VGN’s Meta dataset ID and a Conversions API token stored on the server, and a separate go-ahead.</p></div>')
      + '</div>';
    return o;
  }

  /* ════════════════════════ MODALS ════════════════════════ */
  function root() { let r = document.getElementById('crm-modal-root'); if (!r) { r = document.createElement('div'); r.id = 'crm-modal-root'; document.body.appendChild(r); } return r; }
  let _fid = 0;
  function field(label, inner, hint) {
    const id = 'crmf' + (++_fid);
    inner = inner.replace(/^<(input|select|textarea)/, '<$1 id="' + id + '"');
    return '<div class="v2-field crm-field"><label for="' + id + '">' + label + '</label>' + inner + (hint ? '<small class="crm-note">' + hint + '</small>' : '') + '</div>';
  }
  function openModal(o) {
    modal = o;
    const p = popEl(); if (p) p.classList.add('is-corner');   // a form is open: the new-lead pop-up waits in the corner
    root().innerHTML = '<div class="modal-overlay crm-overlay" data-crm-act="modal-bg"><div class="modal crm-modal" role="dialog" aria-modal="true" aria-labelledby="crm-mt"><div class="modal-header"><span id="crm-mt">' + o.title + '</span><button class="crm-x" type="button" data-crm-act="modal-close" aria-label="Close">×</button></div><form id="crm-mform" novalidate><div class="modal-body">' + o.body + '<p class="crm-modal-err" id="crm-merr" role="alert"></p></div><div class="modal-footer"><button class="v2-btn-ghost" type="button" data-crm-act="modal-close">' + (o.ok ? 'Cancel' : 'Close') + '</button>' + (o.ok ? '<button class="v2-btn-primary" type="submit">' + o.ok + '</button>' : '') + '</div></form></div></div>';
    const f = document.getElementById('crm-mform');
    f.addEventListener('submit', e => { e.preventDefault(); submit(); });
    f.addEventListener('change', () => o.onChange && o.onChange(f));
    if (o.onChange) o.onChange(f);
    const first = f.querySelector('input:not([type=hidden]):not([type=radio]),select,textarea,input[type=radio]:checked'); if (first) first.focus();
  }
  function closeModal() { root().innerHTML = ''; modal = null; }
  async function submit() {
    const f = document.getElementById('crm-mform'), btn = f.querySelector('button[type=submit]');
    const v = Object.fromEntries(new FormData(f).entries());
    const err = document.getElementById('crm-merr');
    const pre = modal.validate && modal.validate(v); if (pre) { err.textContent = pre; return; }
    btn.disabled = true; err.textContent = '';
    try {
      const r = await modal.onOk(v);
      if (r && r.error) { err.textContent = r.error; btn.disabled = false; return; }
      closeModal(); toast(r && r.msg); await refresh();
      if (r && typeof r.after === 'function') r.after();
    } catch (e) { err.textContent = e.message || String(e); btn.disabled = false; }
  }
  async function call(fn, args) {
    const { data, error } = await sb.rpc(fn, args);
    if (error) return { error: error.message || 'Something went wrong.' };
    return data || {};
  }
  const otrSelect = cur => '<select class="v2-select" name="otr"><option value="">—</option>' + ['yes', 'no', 'unsure'].map(x => '<option' + (cur === x ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>';

  function callModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id], early = a.milestone === 'app_received' || a.milestone === 'first_conv';
    openModal({
      title: 'Log call · ' + h(d.full_name),
      body: '<p class="crm-note">Call ' + h(fmtPhone(d.phone)) + ' from Google Voice as usual, then record what happened. Saved with your name and the time.</p>'
        + '<div class="crm-radios" role="radiogroup" aria-label="Call result">' + [['answered', 'Answered'], ['no_answer', 'No answer'], ['callback', 'Call back'], ['wrong', 'Wrong number']].map((r, i) => '<label class="crm-chip-radio"><input type="radio" name="result" value="' + r[0] + '"' + (i === 0 ? ' checked' : '') + '/><span>' + r[1] + '</span></label>').join('') + '</div>'
        + '<div data-show="answered">' + (early ? '<div class="crm-row2">' + field('Years of driving', '<input class="v2-input" type="number" min="0" max="70" name="years" value="' + (d.years_experience == null ? '' : d.years_experience) + '"/>') + field('OTR lease interest', otrSelect(d.otr_interest)) + '</div>' : '')
        + field('What happened?', '<select class="v2-select" name="outcome">' + (early ? '<option value="proceed_docs">Driver wants to proceed — request documents now</option><option value="proceed">Driver wants to proceed — documents later</option>' : '') + '<option value="note">Talked — note only</option><option value="callback">Call back later</option></select>',
          early ? '“Wants to proceed” only after explaining the OTR lease position.' : '') + '</div>'
        + '<div data-show="when">' + field('Promised date and time (Chicago)', '<input class="v2-input" type="datetime-local" name="when" value="' + isoToInput(addDays(Date.now(), 1, 10, 0)) + '"/>', 'Visible to the team; assigned to ' + h(ownerName(a.owner_id)) + '.') + '</div>'
        + '<div data-show="wrong"><p class="crm-warn">Flags ' + h(fmtPhone(d.phone)) + ' and blocks calls and texts until someone corrects it.</p></div>'
        + field('Note (optional)', '<input class="v2-input" name="note" maxlength="200"/>'),
      ok: 'Save',
      onChange: f => {
        const r = f.result.value, out = f.outcome ? f.outcome.value : '';
        f.querySelector('[data-show=answered]').hidden = r !== 'answered';
        f.querySelector('[data-show=wrong]').hidden = r !== 'wrong';
        f.querySelector('[data-show=when]').hidden = !(r === 'callback' || (r === 'answered' && out === 'callback'));
      },
      validate: v => ((v.result === 'callback' || (v.result === 'answered' && v.outcome === 'callback')) && !inputToIso(v.when)) ? 'Pick the date and time you promised.' : null,
      onOk: v => call('crm_log_call', {
        p_attempt: attId, p_result: v.result,
        p_callback_at: (v.result === 'callback' || v.outcome === 'callback') ? inputToIso(v.when) : null,
        p_years: v.result === 'answered' && v.years !== '' && v.years != null ? parseInt(v.years, 10) : null,
        p_otr: v.result === 'answered' && v.otr ? v.otr : null,
        p_outcome: v.result === 'answered' ? v.outcome : null, p_note: v.note || null,
      }),
    });
  }
  function addLeadModal() {
    const names = D.team.filter(t => t.active).map(t => t.display_name).sort(), me = myName();
    openModal({
      title: 'Add lead',
      body: '<p class="crm-note">For leads that did not use the FleetGuards form: Indeed, Craigslist, phone calls, referrals, Facebook Instant Forms. Website applications arrive by themselves.</p>'
        + '<div class="crm-row2">' + field('Full name', '<input class="v2-input" name="name" required maxlength="120" autocomplete="off"/>') + field('Cell', '<input class="v2-input" name="phone" required maxlength="20" inputmode="tel" autocomplete="off"/>') + '</div>'
        + '<div class="crm-row2">' + field('Original source', '<select class="v2-select" name="source">' + SOURCES.map(s => '<option>' + s + '</option>').join('') + '</select>')
        + field('Owner', '<select class="v2-select" name="owner">' + names.map(n => '<option' + (n === me ? ' selected' : '') + '>' + h(n) + '</option>').join('') + '</select>') + '</div>'
        + '<div data-show="meta">' + field('Meta lead ID (from the Instant Form)', '<input class="v2-input" name="metaLeadId" maxlength="40"/>', 'Kept so the pre-screen signal can be matched later.') + '</div>'
        + '<label class="crm-check"><input type="checkbox" name="smsConsent" value="1"/> Driver gave written consent to automated texts</label>'
        + '<p class="crm-note">Without it the driver can still be called, but will never get automated outreach.</p>'
        + field('Note (optional)', '<input class="v2-input" name="note" maxlength="200"/>'),
      ok: 'Add lead',
      onChange: f => { f.querySelector('[data-show=meta]').hidden = f.source.value !== 'Meta'; },
      validate: v => (!v.name.trim() ? 'Enter the driver’s name.' : String(v.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').length !== 10 ? 'Enter a 10-digit US cell number.' : null),
      onOk: async v => {
        const r = await call('crm_add_manual_lead', { p_name: v.name.trim(), p_phone: v.phone.trim(), p_source: v.source, p_owner_name: v.owner || null, p_meta_lead_id: (v.source === 'Meta' && v.metaLeadId) ? v.metaLeadId.trim() : null, p_sms_consent: !!v.smsConsent, p_note: v.note || null });
        if (r.error) return r;
        return { msg: 'Lead added: ' + r.ref + (r.review_with ? '. Same phone as ' + r.review_with + ', flagged for review.' : '.'), after: () => openDriver(r.driver_id, 'drivers') };
      },
    });
  }
  function phoneModal(driverId) {
    const d = D.drv[driverId];
    openModal({ title: 'Change number · ' + h(d.full_name), body: field('Correct phone', '<input class="v2-input" name="phone" value="' + h(fmtPhone(d.phone)) + '" inputmode="tel"/>'), ok: 'Save',
      validate: v => String(v.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').length !== 10 ? 'Enter a 10-digit US phone number.' : null,
      onOk: v => call('crm_correct_phone', { p_driver: driverId, p_phone: v.phone }) });
  }
  function infoModal(title, html) { openModal({ title, body: html, ok: null }); }

  /* Screening steps after the MVR: one step at a time; approvals need a tick. */
  function stepModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id], step = NEXT[a.milestone];
    if (!step) return;
    const [to, verb, confirm, when, past] = step;
    let body = '<p class="crm-note">From <b>' + h(msLabel(a.milestone)) + '</b> to <b>' + h(msLabel(to)) + '</b>. Saved with your name and the time.</p>';
    if (confirm) body += '<label class="crm-check"><input type="checkbox" name="confirmed" value="1"/> I confirm: ' + h(msLabel(to).toLowerCase()) + '</label>';
    if (when) body += field(past ? 'When was it completed? (Chicago)' : 'Date and time (Chicago)', '<input class="v2-input" type="datetime-local" name="when" value="' + isoToInput(past ? Date.now() : addDays(Date.now(), 1, 9, 0)) + '"/>',
      to === 'dt_completed' ? 'The ' + h(D.settings.test_result_hours || 48) + '-hour result reminder counts from this time.' : to === 'dt_scheduled' ? 'Booking the test does not start the result reminder.' : to === 'orientation' ? 'The final milestone.' : '');
    openModal({ title: h(verb) + ' · ' + h(d.full_name), body, ok: 'Save',
      validate: v => (confirm && !v.confirmed) ? 'Tick the confirmation first.' : (when && !inputToIso(v.when)) ? 'Pick the date and time.' : null,
      onOk: v => call('crm_advance', { p_attempt: attId, p_to: to, p_confirmed: !!v.confirmed, p_when: when ? inputToIso(v.when) : null, p_years: null, p_otr: null }) });
  }
  function mvrModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id];
    openModal({
      title: 'MVR decision · ' + h(d.full_name),
      body: '<div class="crm-radios" role="radiogroup" aria-label="MVR decision"><label class="crm-chip-radio"><input type="radio" name="dec" value="approve" checked/><span>MVR approved</span></label><label class="crm-chip-radio"><input type="radio" name="dec" value="decline"/><span>MVR declined</span></label></div>'
        + '<div data-show="approve"><div class="crm-row2">' + field('Years of driving', '<input class="v2-input" type="number" min="0" max="70" name="years" value="' + (d.years_experience == null ? '' : d.years_experience) + '"/>') + field('OTR lease interest', otrSelect(d.otr_interest)) + '</div>'
        + '<p class="crm-note">“VGN qualified” = 2+ years + OTR lease interest + MVR approved. Internal only, never shared.</p></div>'
        + '<div data-show="decline"><p class="crm-warn">Ends the attempt as “MVR declined”, decided by VGN: no automatic return, no outreach.</p>' + field('Note (optional, internal)', '<input class="v2-input" name="note" maxlength="200"/>') + '</div>'
        + '<label class="crm-check"><input type="checkbox" name="confirmed" value="1"/> I confirm VGN reviewed the MVR and made this decision</label>',
      ok: 'Save',
      onChange: f => { const ap = f.dec.value === 'approve'; f.querySelector('[data-show=approve]').hidden = !ap; f.querySelector('[data-show=decline]').hidden = ap; },
      validate: v => !v.confirmed ? 'Tick the confirmation first.' : null,
      onOk: v => call('crm_mvr_decision', { p_attempt: attId, p_approved: v.dec === 'approve', p_confirmed: true,
        p_years: v.dec === 'approve' && v.years !== '' && v.years != null ? parseInt(v.years, 10) : null,
        p_otr: v.dec === 'approve' && v.otr ? v.otr : null, p_note: v.dec === 'decline' ? (v.note || null) : null }),
    });
  }
  function transferModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id];
    const others = D.team.filter(t => t.active && t.user_id !== a.owner_id).map(t => t.display_name).sort();
    if (!others.length) { toast('There is no other recruiter to hand this driver to.', true); return; }
    openModal({ title: 'Transfer · ' + h(d.full_name),
      body: '<p class="crm-note">Now owned by <b>' + h(ownerName(a.owner_id)) + '</b>. Open follow-ups and promised callbacks move with the driver; due times stay the same.</p>'
        + field('New owner', '<select class="v2-select" name="to">' + others.map(n => '<option>' + h(n) + '</option>').join('') + '</select>')
        + field('Note (optional)', '<input class="v2-input" name="note" maxlength="200"/>'),
      ok: 'Transfer', onOk: v => call('crm_transfer', { p_attempt: attId, p_to_name: v.to, p_note: v.note || null }) });
  }
  function endModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id];
    const grp = g => Object.keys(REASONS).filter(k => REASONS[k][1] === g).map(k => '<option value="' + k + '">' + h(REASONS[k][0]) + '</option>').join('');
    openModal({ title: 'End this attempt · ' + h(d.full_name),
      body: '<p class="crm-note">Stage at exit: <b>' + h(msLabel(a.milestone)) + '</b>. Saved with your name as the person recording it.</p>'
        + field('Reason', '<select class="v2-select" name="reason"><option value="">Choose…</option><optgroup label="Inactive: can return later">' + grp('inactive') + '</optgroup><optgroup label="Closed by VGN: no automatic return">' + grp('closed') + '</optgroup></select>')
        + field('Who decided?', '<select class="v2-select" name="by"><option>Driver</option><option>VGN</option><option>Unknown</option></select>', 'The person recording and the party deciding can differ.')
        + '<p class="crm-note" data-hint></p>' + field('Note (optional, internal)', '<input class="v2-input" name="note" maxlength="200"/>'),
      ok: 'End attempt',
      onChange: f => {
        const r = REASONS[f.reason.value];
        if (r) { f.by.value = r[2]; f.by.disabled = r[1] === 'closed'; }
        f.querySelector('[data-hint]').textContent = !r ? '' : r[1] === 'closed' ? 'Closed by VGN: no outreach and no automatic return.'
          : 'Inactive: back in the free queue on day ' + (D.settings.return_days || 30) + ', or as soon as the driver gets back in touch.';
      },
      validate: v => !v.reason ? 'Pick a reason.' : null,
      onOk: v => call('crm_end_attempt', { p_attempt: attId, p_reason: v.reason, p_decided_by: v.by || REASONS[v.reason][2], p_note: v.note || null }) });
  }
  function replyModal(attId) {
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id];
    openModal({ title: 'Driver got back in touch · ' + h(d.full_name),
      body: '<p class="crm-note">Releases the driver to the free queue now, instead of on ' + h(a.return_at ? fmtDate(a.return_at) : 'day 30') + '. Carl or Ray then claims to start a new attempt.</p>'
        + field('What did they say? (optional)', '<textarea class="v2-input" name="text" rows="2" maxlength="300"></textarea>'),
      ok: 'Release to free queue', onOk: v => call('crm_record_reply', { p_attempt: attId, p_text: v.text || null, p_reply_id: null }) });
  }
  /* Phase 5: contact permission, message preview, Meta fields */
  function contactModal(driverId, ch) {
    const d = D.drv[driverId], sms = ch === 'sms';
    const opts = sms ? [['yes', 'Driver agreed to automated texts'], ['no', 'Driver opted out of texts']]
      : [['save', 'Only save the address'], ['yes', 'Driver agreed to emails'], ['no', 'Driver opted out of emails']];
    const on = sms ? (d.sms_consent && !d.sms_opt_out ? 'no' : 'yes') : (!d.email ? 'save' : d.email_consent && !d.email_opt_out ? 'no' : 'yes');
    openModal({ title: (sms ? 'Automated texts · ' : 'Email · ') + h(d.full_name),
      body: (sms ? '<p class="crm-note">Phone ' + h(fmtPhone(d.phone)) + '. Automated texts go out only with the driver’s written consent. A STOP reply or an opt-out cancels the queued texts at once.</p>'
          : field('Email address', '<input class="v2-input" type="email" name="email" maxlength="120" autocomplete="off" value="' + h(d.email || '') + '"/>'))
        + '<div class="crm-radios crm-radios-col" role="radiogroup" aria-label="Permission">' + opts.map(x => '<label class="crm-chip-radio"><input type="radio" name="choice" value="' + x[0] + '"' + (x[0] === on ? ' checked' : '') + '/><span>' + h(x[1]) + '</span></label>').join('') + '</div>'
        + '<div data-show="src">' + field('Where did this come from?', '<input class="v2-input" name="src" maxlength="200" autocomplete="off" placeholder="e.g. driver said on the phone, Dec 4"/>', 'Kept as evidence with your name and the time.') + '</div>',
      ok: 'Save',
      onChange: f => { f.querySelector('[data-show=src]').hidden = f.choice.value === 'save'; },
      validate: v => (!sms && v.choice !== 'no' && !String(v.email || '').trim()) ? 'Enter the email address.'
        : (!sms && v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v.email).trim())) ? 'That email address does not look right.'
        : (v.choice !== 'save' && !String(v.src || '').trim()) ? 'Say where this came from.' : null,
      onOk: v => call('crm_set_contact', { p_driver: driverId, p_channel: ch, p_allowed: v.choice === 'save' ? null : v.choice === 'yes', p_source: v.choice === 'save' ? null : String(v.src).trim(), p_email: sms ? null : (String(v.email || '').trim() || null) }),
    });
  }
  async function previewModal(attId) {
    const r = await call('crm_outreach_preview', { p_attempt: attId });
    if (r.error) { toast(r.error, true); return; }
    const a = D.attempts.find(x => x.id === attId), d = D.drv[a.driver_id];
    const blk = (label, x, sms) => '<div class="crm-set"><h3>' + label + ' ' + (x.block ? pill('amber', 'Would not send: ' + x.block) : pill('green', 'Allowed now')) + '</h3>'
      + (x.body ? '<pre class="crm-pre">' + h(x.body) + '</pre>' + (sms ? '<small class="crm-note">' + x.body.length + ' of 153 characters (one text)</small>' : '') : '') + '</div>';
    infoModal('Messages · ' + h(d.full_name), '<p class="crm-note">Draft wording for VGN to approve. Test mode sends nothing.</p>' + blk('Text', r.sms || {}, true) + blk('Email', r.email || {}, false));
  }
  function payloadModal(evId) {
    const e = (M.list || []).find(x => x.id === evId); if (!e) return;
    const el = e.eligibility || {};
    infoModal('Event ' + h(e.id), '<p class="crm-note">' + h(el.label || '') + '</p><p class="crm-note">The complete set of fields' + (el.code === 'internal' ? ' that would be built. This event is internal only and is never sent.' : ' a real sender would send. The phone is a one-way hash; no name, notes or screening results.') + '</p><pre class="crm-pre">' + h(JSON.stringify(e.payload, null, 2)) + '</pre>');
  }
  async function claimFlow(attId) {
    const a = D.attempts.find(x => x.id === attId);
    const from = currentPage === 'crm-free' ? 'free' : currentPage === 'crm-desk' ? 'desk' : currentPage === 'crm-driver' ? S.from : 'drivers';
    const finish = async r => { alertsPoll(); if (r.error) { toast(r.error, true); await refresh(); return; } toast(r.msg); await refresh(); openDriver(a.driver_id, from); };
    if (myName()) return finish(await call('crm_claim', { p_attempt: attId, p_owner_name: null }));
    // Admin (not a recruiter): choose who takes the driver.
    const names = D.team.filter(t => t.active).map(t => t.display_name).sort();
    openModal({ title: 'Claim · ' + h(D.drv[a.driver_id].full_name),
      body: field('Who takes this driver?', '<select class="v2-select" name="owner">' + names.map(n => '<option>' + h(n) + '</option>').join('') + '</select>', 'They own the new attempt.'),
      ok: 'Claim', onOk: async v => { const r = await call('crm_claim', { p_attempt: attId, p_owner_name: v.owner }); if (r.error) return r; return { msg: r.msg, after: () => openDriver(a.driver_id, 'drivers') }; } });
  }

  /* ════════════════════════ RENDER + ROUTING ════════════════════════ */
  let _c = null, _page = null, _seq = 0;
  async function render(c, page) {
    _c = c; _page = page;
    if (page === 'crm-reports') { R.cache = {}; R.loading = {}; }   // always fresh numbers when the page opens
    if (page === 'crm-meta') M.list = null;
    const seq = ++_seq;
    if (!D) c.innerHTML = '<div class="v2-region crm-root"><div class="v2-page-head"><h1>CRM</h1><p>Loading…</p></div></div>';
    try { await load(false); } catch (e) {
      if (seq === _seq) c.innerHTML = '<div class="v2-region crm-root">' + head('CRM', '') + '<div class="crm-banner is-bad"><b>Could not load the CRM.</b> ' + h(e.message || e) + '</div></div>';
      return;
    }
    if (seq !== _seq) return;
    draw();
    if (page === 'crm-driver' && S.driverId && D.drv[S.driverId]) {
      try { await loadProfile(S.driverId); if (seq === _seq) draw(); } catch (e) { toast('Could not load the history: ' + (e.message || e), true); }
    }
  }
  function draw() {
    if (!_c || !D) return;
    const p = _page;
    const html = p === 'crm-desk' ? desk() : p === 'crm-pipeline' ? pipeline() : p === 'crm-drivers' ? drivers() : p === 'crm-driver' ? profile(profileCache[S.driverId])
      : p === 'crm-settings' ? settings()
      : p === 'crm-free' ? freeLeads()
      : p === 'crm-outreach' ? outreach()
      : p === 'crm-reports' ? reports()
      : p === 'crm-meta' ? metaPage()
      : desk();
    _c.innerHTML = '<div class="v2-region crm-root">' + html + '</div>';
    const t = document.getElementById('page-title'); if (t) t.textContent = title(p);
  }
  async function refresh() { profileCache = {}; R.cache = {}; R.loading = {}; M.list = null; await load(true); if (_page) { draw(); if (_page === 'crm-driver' && S.driverId) { try { await loadProfile(S.driverId); draw(); } catch (e) { } } } }
  function title(p) {
    if (p === 'crm-driver') { const d = D && D.drv[S.driverId]; return 'CRM · ' + (d ? d.full_name : 'Driver'); }
    return (typeof PAGE_TITLES !== 'undefined' && PAGE_TITLES[p]) || 'CRM';
  }
  function hashFor(p) { return p === 'crm-driver' ? '#/crm/driver/' + encodeURIComponent(S.driverId || '') + '?from=' + encodeURIComponent(S.from) : '#/crm/' + (CHILD[p] || 'desk'); }
  function applyHash(hash) {
    let m = String(hash || '').match(/^#\/crm\/driver\/([^?]+)(?:\?from=(\w+))?/);
    if (m) { S.driverId = decodeURIComponent(m[1]); S.from = PAGE_OF[m[2]] ? m[2] : 'drivers'; return 'crm-driver'; }
    m = String(hash || '').match(/^#\/crm\/(\w+)/);
    return m && PAGE_OF[m[1]] ? PAGE_OF[m[1]] : null;
  }
  function applyStartHash() {
    const p = applyHash(location.hash);
    if (p && pageAllowed(p)) currentPage = p;
    try { history.replaceState({ fg: currentPage, v: currentVehicleId }, '', isCrmPage(currentPage) ? hashFor(currentPage) : location.pathname + location.search); } catch (e) { }
  }
  function openDriver(id, from) { S.driverId = id; S.from = from || 'drivers'; navigate('crm-driver'); }
  function syncNav(page) {
    const nav = document.getElementById('crm-nav'); if (!nav) return;
    const can = typeof canSeeCrm === 'function' && canSeeCrm();
    nav.style.display = can ? '' : 'none';
    if (!can) return;
    const crm = isCrmPage(page), expanded = S.navOpen == null ? crm : S.navOpen;
    const tog = document.getElementById('crm-nav-toggle'), list = document.getElementById('crm-nav-list');
    tog.setAttribute('aria-expanded', String(expanded)); tog.setAttribute('aria-label', expanded ? 'Hide CRM pages' : 'Show CRM pages');
    list.hidden = !expanded; nav.classList.toggle('is-open', expanded);
    document.getElementById('nav-crm').classList.toggle('active', crm);
    const child = page === 'crm-driver' ? PAGE_OF[S.from] : page;
    list.querySelectorAll('a[data-crm-go]').forEach(a => {
      const on = crm && a.dataset.crmGo === child;
      a.classList.toggle('is-active', on);
      if (on) { a.setAttribute('aria-current', 'page'); if (expanded) a.scrollIntoView({ block: 'nearest' }); } else a.removeAttribute('aria-current');
    });
  }

  /* ════════════════════════ EVENTS ════════════════════════ */
  const ACT = {
    scope: el => { S.scope = el.dataset.v; draw(); },
    'pipe-owner': el => { S.pipeOwner = el.dataset.v; draw(); },
    filter: el => { S.filter = el.dataset.v; draw(); },
    'add-lead': () => addLeadModal(),
    call: el => callModal(el.dataset.id),
    'fix-phone': el => phoneModal(el.dataset.id),
    docs: async el => { el.disabled = true; const r = await call('crm_request_docs', { p_attempt: el.dataset.id }); toast(r.error || r.msg, !!r.error); await refresh(); },
    wants: async el => { el.disabled = true; const r = await call('crm_record_wants', { p_attempt: el.dataset.id }); toast(r.error || r.msg, !!r.error); await refresh(); },
    'docs-in': async el => { el.disabled = true; const r = await call('crm_docs_received', { p_attempt: el.dataset.id }); toast(r.error || r.msg, !!r.error); await refresh(); },
    step: el => stepModal(el.dataset.id),
    mvr: el => mvrModal(el.dataset.id),
    transfer: el => transferModal(el.dataset.id),
    end: el => endModal(el.dataset.id),
    reply: el => replyModal(el.dataset.id),
    claim: async el => { el.disabled = true; await claimFlow(el.dataset.id); },
    'rep-tab': el => { R.tab = el.dataset.v; R.pick = null; draw(); },
    'rep-owner': el => { R.owner = el.dataset.v; R.pick = null; draw(); },
    'rep-range': el => { R.range = el.dataset.v; R.pick = null; draw(); },
    'rep-intake': el => { R.intake = el.dataset.v; R.pick = null; draw(); },
    'rep-week': el => { R.week = addDays(R.week, 7 * +el.dataset.v, 0, 0); R.pick = null; draw(); },
    'rep-pick': el => { R.pick = el.dataset.v ? { id: el.dataset.v } : null; draw(); },
    contact: el => contactModal(el.dataset.id, el.dataset.ch),
    'out-preview': async el => { el.disabled = true; await previewModal(el.dataset.id); el.disabled = false; },
    'out-sim': async el => { el.disabled = true; const r = await call('crm_outreach_simulate', { p_attempt: el.dataset.id, p_kind: el.dataset.kind, p_text: null }); toast(r.error || r.msg, !!r.error); await refresh(); },
    'out-tick': async el => { el.disabled = true; const r = await call('crm_outreach_tick', {}); toast(r.error || ('Job ran: ' + (r.outreach_enrolled || 0) + ' enrolled, ' + (r.outreach_sent_test || 0) + ' sent (test), ' + (r.outreach_suppressed || 0) + ' cancelled.'), !!r.error); await refresh(); },
    'out-filter': el => { S.outFilter = el.dataset.v; draw(); },
    'meta-send': async el => { el.disabled = true; const r = await call('crm_meta_send_test', { p_event: el.dataset.id, p_simulate_failure: !!el.dataset.fail }); toast(r.error || r.msg, !!r.error); M.list = null; draw(); },
    'meta-payload': el => payloadModal(el.dataset.id),
    'show-new': () => { const el = document.getElementById('crm-new-apps'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
    'pop-later': () => { popSnooze(); popClose(); },
    'pop-show': () => { popSnooze(); popClose(); navigate('crm-free'); },
    'pop-claim': async el => {
      el.disabled = true;
      const r = await call('crm_claim', { p_attempt: el.dataset.id, p_owner_name: null });
      toast(r.error || r.msg, !!r.error);
      await alertsPoll();
      if (!r.error) { popClose(); openDriver(el.dataset.driver, 'free'); }
    },
    'modal-close': () => closeModal(),
    'modal-bg': (el, e) => { if (e.target === el) closeModal(); },
  };
  document.addEventListener('click', e => {
    const go = e.target.closest('[data-crm-go]');
    if (go) { e.preventDefault(); if (go.closest('#crm-modal-root')) closeModal(); navigate(go.dataset.crmGo); if (typeof closeNav === 'function') closeNav(); return; }
    if (e.target.closest('#crm-nav-toggle')) { const t = document.getElementById('crm-nav-toggle'); S.navOpen = t.getAttribute('aria-expanded') !== 'true'; syncNav(currentPage); return; }
    const a = e.target.closest('[data-crm-act]');
    if (a && ACT[a.dataset.crmAct]) { if (a.dataset.crmAct === 'modal-bg' && e.target !== a) return; if (a.tagName === 'BUTTON') e.preventDefault(); ACT[a.dataset.crmAct](a, e); return; }
    const row = e.target.closest('[data-crm-driver]');
    if (row) { e.preventDefault(); if (row.closest('#crm-modal-root')) closeModal(); openDriver(row.dataset.crmDriver, row.dataset.from); }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modal) { closeModal(); return; }
    if (e.key === 'Escape' && popEl()) { popSnooze(); popClose(); return; }
    if (e.key === 'Enter' && e.target.matches && e.target.matches('tr[data-crm-driver]')) openDriver(e.target.dataset.crmDriver, e.target.dataset.from);
  });
  document.addEventListener('input', e => {
    if (e.target.dataset && e.target.dataset.crmInput === 'q') { S.q = e.target.value; const pos = e.target.selectionStart; draw(); const i = document.querySelector('[data-crm-input=q]'); if (i) { i.focus(); i.setSelectionRange(pos, pos); } }
  });
  const SETTING_SAVED = { assign_mode: 'New website lead owner rule saved.', outreach_mode: 'Inactive outreach setting saved.', meta_mode: 'Meta feedback setting saved.', meta_share_website: 'Website sharing setting saved.' };
  document.addEventListener('change', async e => {
    const k = e.target.dataset && e.target.dataset.crmChange;
    if (!k) return;
    const col = k === 'assign' ? 'assign_mode' : k;
    if (!SETTING_SAVED[col]) return;
    const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    const { error } = await sb.from('crm_settings').update({ [col]: val, updated_at: new Date().toISOString() }).eq('id', 1);
    toast(error ? 'Could not save: ' + error.message : SETTING_SAVED[col], !!error); await refresh();
  });
  /* Pipeline: dropping a card on another column never moves the driver. */
  document.addEventListener('dragstart', e => { const c = e.target.closest && e.target.closest('.crm-card'); if (c) e.dataTransfer.setData('text/plain', c.dataset.att); });
  document.addEventListener('dragover', e => { const col = e.target.closest && e.target.closest('.crm-col'); if (col) { e.preventDefault(); col.classList.add('is-drop'); } });
  document.addEventListener('dragleave', e => { const col = e.target.closest && e.target.closest('.crm-col'); if (col) col.classList.remove('is-drop'); });
  document.addEventListener('drop', e => {
    const col = e.target.closest && e.target.closest('.crm-col'); if (!col || !D) return;
    e.preventDefault(); col.classList.remove('is-drop');
    const a = D.attempts.find(x => x.id === e.dataTransfer.getData('text/plain')); if (!a) return;
    const target = STAGES.find(s => s.key === col.dataset.stage); if (stageOf(a.milestone).key === target.key) return;
    const d = D.drv[a.driver_id], i = MS_ORDER.indexOf(a.milestone), j = MS_ORDER.indexOf(target.ms[0]);
    const path = j > i ? MS_ORDER.slice(i + 1, j + 1) : [];
    infoModal('Cards don’t move by dragging', '<p><b>' + h(d.full_name) + '</b> is at “' + h(msLabel(a.milestone)) + '”.</p>'
      + (path.length ? '<p class="crm-note">To reach ' + h(target.label) + ', record each step on the profile:</p><ol class="crm-ol">' + path.map(m => '<li>' + h(msLabel(m)) + (['mvr_approved', 'ch_cleared', 'dt_cleared'].includes(m) ? ' — needs an explicit confirmation' : '') + '</li>').join('') + '</ol>'
        : '<p class="crm-note">Moving backwards is not allowed.</p>')
      + '<button class="v2-btn-primary crm-mt" type="button" data-crm-driver="' + h(d.id) + '" data-from="pipeline">Open ' + h(d.full_name) + '</button>');
  });

  /* ════════════════════════ NEW-LEAD ALERTS ════════════════════════ */
  // Once a minute, while signed in, ask the database which new leads nobody owns
  // yet (crm_unclaimed). Everyone who can open the CRM gets a count on the CRM
  // menu item and in the browser tab title. Carl and Ray (team members who are not
  // admins) also get a pop-up on whatever page they are on: once per new lead, and
  // again 30 minutes after "Later" while a lead is still unclaimed.
  const AL = { timer: null, list: [], sig: null, baseTitle: null, busy: false };
  const alKey = k => 'crm_alert_' + k + '_' + ((typeof currentUser !== 'undefined' && currentUser && currentUser.id) || 'me');
  const typing = () => { const el = document.activeElement; return !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName); };
  async function alertsPoll() {
    if (AL.busy || typeof canSeeCrm !== 'function' || !canSeeCrm()) return;
    AL.busy = true;
    try {
      const { data, error } = await sb.rpc('crm_unclaimed');
      if (error) return;
      AL.list = Array.isArray(data) ? data : [];
      const sig = AL.list.map(x => x.attempt_id).join(','), changed = AL.sig !== null && sig !== AL.sig;
      AL.sig = sig;
      if (changed && D) D.at = 0;   // the next CRM page opened fetches fresh data instead of a copy up to 30 s old
      alertsChrome();
      // Keep the lists current without a reload: fetch again when the new leads
      // changed, otherwise just redraw so the waiting timers move on.
      if (D && _c && !modal && !typing() && ['crm-desk', 'crm-free', 'crm-pipeline'].includes(currentPage)) {
        if (changed) await refresh(); else draw();
      }
      popMaybe();
    } catch (e) { /* offline for a moment: try again next minute */ } finally { AL.busy = false; }
  }
  function alertsChrome() {
    const n = AL.list.length, nav = document.getElementById('nav-crm');
    if (nav) {
      let b = nav.querySelector('.crm-nav-badge');
      if (n && !b) { b = document.createElement('span'); b.className = 'crm-nav-badge'; nav.appendChild(b); }
      if (b) { if (n) { b.textContent = n; b.title = plural(n, 'new lead') + ' waiting for an owner'; } else b.remove(); }
    }
    if (AL.baseTitle === null) AL.baseTitle = document.title.replace(/^\(\d+\) /, '');
    document.title = (n ? '(' + n + ') ' : '') + AL.baseTitle;
  }
  const popEl = () => document.getElementById('crm-pop');
  function popClose() { const el = popEl(); if (el) el.remove(); }
  function popSnooze() { try { localStorage.setItem(alKey('until'), String(Date.now() + 30 * 60e3)); } catch (e) { } }
  function popMaybe() {
    if (!(typeof isRecruiter === 'function' && isRecruiter()) || !AL.list.length) { popClose(); return; }
    if (popEl()) { popRender(); return; }
    let seen = [], until = 0;
    try { seen = JSON.parse(localStorage.getItem(alKey('seen')) || '[]'); until = +localStorage.getItem(alKey('until')) || 0; } catch (e) { }
    if (AL.list.some(x => !seen.includes(x.attempt_id)) || Date.now() >= until) popRender();
  }
  function popRender() {
    const list = AL.list, n = list.length;
    try { localStorage.setItem(alKey('seen'), JSON.stringify(list.map(x => x.attempt_id))); } catch (e) { }
    popSnooze();
    let el = popEl();
    if (!el) { el = document.createElement('div'); el.id = 'crm-pop'; document.body.appendChild(el); }
    const corner = !!modal || Array.from(document.querySelectorAll('.modal-overlay')).some(m => m.offsetParent !== null);
    el.className = 'crm-pop-bg' + (corner ? ' is-corner' : '');
    el.innerHTML = '<div class="crm-pop" role="' + (corner ? 'status' : 'dialog') + '" aria-label="New driver leads"' + (corner ? '' : ' aria-modal="true"') + '>'
      + '<div class="crm-pop-top"><span class="crm-pop-dot" aria-hidden="true"></span><span class="crm-pop-kicker">' + (n === 1 ? 'New driver lead' : 'New driver leads') + '</span>'
      + '<button class="crm-x" type="button" data-crm-act="pop-later" aria-label="Close, remind me in 30 minutes">×</button></div>'
      + '<h2 class="crm-pop-title">' + plural(n, 'lead') + ' waiting for an owner</h2>'
      + '<p class="crm-pop-sub">First to claim owns the lead. The other recruiter sees this too.</p>'
      + list.slice(0, 5).map(x => '<div class="crm-pop-row"><div class="crm-pop-who"><b>' + h(x.name) + '</b><small>' + h(x.source) + (x.added_by ? ' · added by ' + h(x.added_by) : '') + ' ' + waitChip(x.received_at) + '</small></div>'
        + '<button class="crm-claim-btn" type="button" data-crm-act="pop-claim" data-id="' + h(x.attempt_id) + '" data-driver="' + h(x.driver_id) + '">Claim</button></div>').join('')
      + (n > 5 ? '<p class="crm-pop-sub">and ' + (n - 5) + ' more in Free leads</p>' : '')
      + '<div class="crm-pop-foot"><button class="v2-btn-ghost" type="button" data-crm-act="pop-later">Later</button><button class="v2-btn-primary" type="button" data-crm-act="pop-show">Show me</button></div></div>';
  }
  function startAlerts() {
    if (AL.timer || typeof canSeeCrm !== 'function' || !canSeeCrm()) return;
    alertsPoll();
    AL.timer = setInterval(alertsPoll, 60e3);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) alertsPoll(); });
  }

  window.CRM = { render, syncNav, hashFor, applyHash, applyStartHash, title, openDriver, refresh, startAlerts, checkNewLeads: alertsPoll, _state: S };
})();
