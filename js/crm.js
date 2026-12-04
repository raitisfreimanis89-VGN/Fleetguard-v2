/* ==========================================================================
   FleetGuard recruiting CRM: Phase 2 screens.

   Reads the crm_* tables (row security: admins + crm_team only) and changes
   them ONLY through the database rule functions (crm_log_call, crm_request_docs,
   …), so every screen and the scheduled job apply the same rules.

   Phase 2 scope: Recruiter desk, Pipeline, All drivers, driver profile, manual
   leads, call results, promised callbacks, documents requested + next-day
   follow-up. Free leads, outreach, reports and Meta arrive in later phases and
   their pages say so plainly.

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
    const res = await Promise.all([
      q('crm_team', 'user_id,display_name,active'),
      q('crm_drivers', 'id,full_name,phone,state,years_experience,otr_interest,phone_bad,sms_consent,sms_opt_out,email_opt_out,review_with,is_test,created_at'),
      q('crm_applications', 'id,ref,driver_id,lead_id,source,intake,meta_lead_id,preference,program,received_at,is_test'),
      q('crm_attempts', 'id,application_id,driver_id,n,owner_id,milestone,milestone_at,status,wants_at,wants_by,qualified_at,appt_at,exit_milestone,exit_at,exit_reason,is_free,is_test,created_at'),
      q('crm_tasks', 'id,attempt_id,driver_id,owner_id,kind,label,due_at,status').eq('status', 'open'),
      q('crm_settings', 'intake_mode,test_mode,assign_mode,timezone,doc_reminder_hour').eq('id', 1).maybeSingle(),
    ]);
    const bad = res.find(r => r.error);
    if (bad) throw bad.error;
    const [team, drivers, apps, attempts, tasks, settings] = res.map(r => r.data);
    D = { team: team || [], drivers: drivers || [], apps: apps || [], attempts: attempts || [], tasks: tasks || [], settings: settings || {}, at: Date.now() };
    D.teamName = Object.fromEntries(D.team.map(t => [t.user_id, t.display_name]));
    D.drv = Object.fromEntries(D.drivers.map(d => [d.id, d]));
    D.app = Object.fromEntries(D.apps.map(a => [a.id, a]));
    profileCache = {};
    return D;
  }
  const ownerName = id => (id && D.teamName[id]) || 'Unassigned';
  const attemptsOf = driverId => D.attempts.filter(a => a.driver_id === driverId).sort((a, b) => a.n - b.n);
  const currentAttempt = driverId => { const l = attemptsOf(driverId); return l[l.length - 1]; };
  const appOfAtt = a => D.app[a.application_id];
  const intakeLabel = app => app.intake === 'form' ? 'FleetGuards form' : app.meta_lead_id ? 'Meta form · manual' : 'Manual';
  const inScope = ownerId => S.scope === 'team' || ownerId == null || D.teamName[ownerId] === myName();
  const myName = () => (typeof CRM_ACCESS !== 'undefined' && CRM_ACCESS.name) || null;
  const testTag = rec => rec && rec.is_test ? ' <span class="crm-pill is-gray crm-test">TEST</span>' : '';

  function nextAction(a) {
    if (a.status !== 'open') return '—';
    const t = D.tasks.filter(x => x.attempt_id === a.id).sort((x, y) => T(x.due_at) - T(y.due_at))[0];
    if (t) return t.label;
    if (a.milestone === 'first_conv' && !a.wants_at) return 'Confirm interest, then request documents';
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
  };
  const profileHref = id => '#/crm/driver/' + encodeURIComponent(id);

  /* ════════════════════════ RECRUITER DESK ════════════════════════ */
  function desk() {
    const now = Date.now(), endToday = addDays(dayStart(now), 1, 0, 0);
    const due = D.tasks.filter(t => T(t.due_at) < endToday && inScope(t.owner_id)).sort((a, b) => T(a.due_at) - T(b.due_at));
    const late = due.filter(t => T(t.due_at) < now).length;
    const kinds = { docs: 0, callback: 0, test_result: 0 }; due.forEach(t => { kinds[t.kind] = (kinds[t.kind] || 0) + 1; });
    const fresh = D.attempts.filter(a => a.status === 'open' && a.milestone === 'app_received' && inScope(a.owner_id)).sort((a, b) => T(a.milestone_at) - T(b.milestone_at));
    const ws = dayStart(now), we = addDays(ws, 7, 0, 0);
    const yard = D.attempts.filter(a => a.status === 'open' && a.milestone === 'orientation' && a.appt_at && T(a.appt_at) >= ws && T(a.appt_at) < we && inScope(a.owner_id));
    const mine = myName();
    let o = head('Recruiter desk', h(fmtDay(now)) + ' · Chicago time',
      seg('scope', [['team', 'Team work'], ['mine', mine ? 'My work (' + mine + ')' : 'My work']], S.scope)
      + '<button class="v2-btn-primary" type="button" data-crm-act="add-lead">' + IC.plus + 'Add lead</button>');
    o += testBanner();
    o += '<div class="crm-tiles">'
      + tile(late ? 'v2-accent-amber' : 'v2-accent-green', due.length, 'Follow-ups due today', [kinds.docs && plural(kinds.docs, 'document'), kinds.callback && plural(kinds.callback, 'callback'), kinds.test_result && plural(kinds.test_result, 'test result')].filter(Boolean).join(' · ') || 'All clear', true)
      + tile('v2-accent-cyan', fresh.length, 'New applications', 'Waiting for a first call')
      + tile('v2-accent-green', '—', 'Free leads', 'Arrives in Phase 3')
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
    const na = fresh.map(a => { const d = D.drv[a.driver_id], app = appOfAtt(a); return '<a class="crm-mini" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="desk">' + whoCell(d, h(app.source) + ' · ' + h(intakeLabel(app)) + ' · ' + fmtAge(Date.now() - T(app.received_at)) + ' ago') + '<span class="crm-mini-r">' + h(ownerName(a.owner_id)) + '</span></a>'; }).join('') || '<p class="crm-note">No one is waiting for a first call.</p>';
    const yd = yard.map(a => { const d = D.drv[a.driver_id]; return '<a class="crm-mini" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="desk">' + whoCell(d, 'Orientation at the yard') + '<span class="crm-mini-r">' + h(fmtDT(a.appt_at)) + '</span></a>'; }).join('') || '<p class="crm-note">No yard appointments in the next 7 days.</p>';
    const im = D.settings.intake_mode;
    const intake = '<div class="crm-kv"><span>FleetGuards landing page</span>' + (im === 'all' ? pill('green', 'Automatic') : im === 'test_only' ? pill('amber', 'Test leads only') : pill('gray', 'Off')) + '</div>'
      + '<div class="crm-kv"><span>Indeed, Craigslist, phone, referrals, Meta Instant Forms</span>' + pill('gray', 'Add lead') + '</div>';
    o += '<div class="crm-grid-2"><div class="crm-stack">' + follow + panel('v2-accent-cyan', 'New applications', fresh.length, na) + '</div>'
      + '<div class="crm-stack">' + panel('v2-accent-green', 'Free to claim', null, '<p class="crm-note">Returning drivers (after a reply or 30 days) arrive here in Phase 3.</p>')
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
          return '<a class="crm-card' + (late ? ' is-late' : '') + '" href="' + profileHref(d.id) + '" data-crm-driver="' + h(d.id) + '" data-from="pipeline" draggable="true" data-att="' + h(a.id) + '">'
            + '<span class="crm-card-name">' + h(d.full_name) + testTag(d) + '</span>'
            + '<span class="crm-card-ms">' + h(msLabel(a.milestone)) + '</span>'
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
      .filter(x => S.filter === 'all' || (S.filter === 'review' ? !!x.d.review_with : x.a.status === S.filter))
      .sort((a, b) => T(b.app.received_at) - T(a.app.received_at));
    let o = head('All drivers', 'Applications, ownership and recruiting history across all sources',
      '<button class="v2-btn-primary" type="button" data-crm-act="add-lead">' + IC.plus + 'Add lead</button>');
    o += testBanner();
    o += '<div class="crm-toolbar"><input class="v2-input crm-search" type="search" placeholder="Search name, phone, source or APP number" value="' + h(S.q) + '" data-crm-input="q" aria-label="Search drivers"/>'
      + seg('filter', [['all', 'All'], ['open', 'Active'], ['inactive', 'Inactive'], ['closed', 'Closed'], ['review', 'Needs review']], S.filter) + '</div>';
    let rows = list.map(x => {
      const st = x.a.status === 'open' ? pill('blue', msShort(x.a.milestone)) : x.a.status === 'closed' ? pill('red', 'Closed by VGN') : pill('amber', 'Inactive');
      const rev = x.d.review_with && D.drv[x.d.review_with] ? ' · <span class="crm-warn">same phone as ' + h(D.drv[x.d.review_with].full_name) + '</span>' : '';
      return '<tr data-crm-driver="' + h(x.d.id) + '" data-from="drivers" tabindex="0"><td>' + whoCell(x.d, h(fmtPhone(x.d.phone)) + rev) + '</td><td>' + h(x.app.source) + '</td><td>' + h(intakeLabel(x.app)) + '</td><td>' + st + '</td><td>' + h(ownerName(x.a.owner_id)) + '</td><td>' + h(x.app.ref) + '</td><td>' + h(fmtDate(x.app.received_at)) + '</td></tr>';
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
    let o = '<nav class="crm-crumb" aria-label="Breadcrumb"><a href="#/crm/' + h(S.from) + '" data-crm-go="' + h(PAGE_OF[S.from] || 'crm-drivers') + '">‹ ' + h(({ desk: 'Recruiter desk', pipeline: 'Pipeline', drivers: 'All drivers' })[S.from] || 'All drivers') + '</a></nav>';
    o += head(h(d.full_name) + testTag(d), sub, open ? '<button class="v2-btn-primary" type="button" data-crm-act="call" data-id="' + h(a.id) + '">' + IC.phone + 'Log call</button>' : '');
    if (d.phone_bad) o += '<div class="crm-banner is-bad"><b>Wrong number:</b> ' + h(fmtPhone(d.phone)) + ' — calls and texts are blocked. <button class="crm-link" type="button" data-crm-act="fix-phone" data-id="' + h(d.id) + '">Correct the number</button></div>';
    if (d.review_with && D.drv[d.review_with]) o += '<div class="crm-banner is-warn"><b>Needs review:</b> same phone as <a href="' + profileHref(d.review_with) + '" data-crm-driver="' + h(d.review_with) + '" data-from="drivers">' + h(D.drv[d.review_with].full_name) + '</a>. Not merged automatically.</div>';
    o += '<div class="crm-band"><div class="crm-band-item"><span>' + (open ? 'Current milestone' : 'Status') + '</span><b>' + h(open ? msLabel(a.milestone) : a.status) + '</b></div><div class="crm-band-item"><span>Assigned to</span><b>' + h(ownerName(a.owner_id)) + '</b></div><div class="crm-band-item"><span>Original source</span><b>' + h(app.source) + '</b></div><div class="crm-band-item"><span>Intake method</span><b>' + h(intakeLabel(app)) + '</b></div><div class="crm-band-item"><span>Attempt</span><b>#' + a.n + ' · ' + h(app.ref) + '</b></div></div>';

    const reached = {}; (p ? p.ms : []).filter(x => x.attempt_id === a.id).forEach(x => { reached[x.milestone] = x; });
    const tl = MS_ORDER.map(m => {
      const r = reached[m], cls = r ? (m === a.milestone && open ? 'is-now' : 'is-done') : 'is-todo';
      let lbl = msLabel(m);
      if (m === 'first_conv' && a.wants_at) lbl += ' · driver wants to proceed';
      return '<li class="crm-tl-row ' + cls + '"><span class="crm-tl-dot"></span><span class="crm-tl-date">' + (r ? h(fmtDate(r.at)) : 'Pending') + '</span><span class="crm-tl-lbl">' + h(lbl) + (r && r.by_name && r.by_name !== 'System' ? '<small>' + h(r.by_name) + '</small>' : '') + '</span></li>';
    }).join('');
    const acts = p ? p.acts : null;
    const hist = acts == null ? '<p class="crm-note">Loading…</p>' : acts.length
      ? '<ul class="crm-act">' + acts.map(x => '<li><span class="crm-act-when">' + h(fmtDT(x.at)) + '</span><span class="crm-act-what">' + h(x.body) + '<small>' + h(x.actor_name) + '</small></span></li>').join('') + '</ul>'
      : '<p class="crm-note">No history yet.</p>';
    const left = panel('v2-accent-blue', 'Recruiting timeline', 'Attempt #' + a.n, '<ul class="crm-tl">' + tl + '</ul>') + panel('v2-accent-cyan', 'Dated history', acts ? acts.length : null, hist);

    let right = '';
    if (open) {
      const tasks = D.tasks.filter(t => t.attempt_id === a.id).sort((x, y) => T(x.due_at) - T(y.due_at));
      let b = '<h3 class="crm-next">' + h(nextAction(a)) + '</h3>';
      if (tasks.length) b += '<ul class="crm-tasks">' + tasks.map(t => '<li><span>' + h(t.label) + '<small>' + h(ownerName(t.owner_id)) + '</small></span>' + dueLabel(t) + '</li>').join('') + '</ul>';
      if (a.milestone === 'app_received') b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="call" data-id="' + h(a.id) + '">' + IC.phone + 'Log first call</button>';
      else if (a.milestone === 'first_conv') b += '<div class="crm-btnrow crm-mt"><button class="v2-btn-primary" type="button" data-crm-act="docs" data-id="' + h(a.id) + '">Request documents</button>' + (a.wants_at ? '' : '<button class="v2-btn-ghost" type="button" data-crm-act="wants" data-id="' + h(a.id) + '">Driver wants to proceed</button>') + '</div>';
      else if (a.milestone === 'docs_requested') b += '<button class="v2-btn-primary crm-mt" type="button" data-crm-act="docs-in" data-id="' + h(a.id) + '">Record documents received</button><p class="crm-note crm-mt">Drivers send documents through IntelliApp, text or email. The CRM records the step only.</p>';
      else b += '<p class="crm-note crm-mt">MVR decision, Clearinghouse, drug test and orientation are recorded here from Phase 3.</p>';
      right += panel(tasks.some(t => T(t.due_at) < Date.now()) ? 'v2-accent-amber' : 'v2-accent-green', 'Next action', tasks.length ? tasks.length + ' open' : null, b);
    }
    right += panel('v2-accent-cyan', 'Contact', null,
      '<div class="crm-kv"><span>Phone</span><b>' + h(fmtPhone(d.phone)) + (d.phone_bad ? ' ' + pill('red', 'Wrong number') : '') + '</b></div>'
      + '<div class="crm-kv"><span>Automated texts</span>' + (d.sms_consent ? (d.sms_opt_out ? pill('gray', 'Opted out') : pill('green', 'Consent on file')) : pill('amber', 'No written consent')) + '</div>'
      + '<p class="crm-note">Call and text from Google Voice as today, then log the result here.</p>'
      + (d.phone_bad ? '' : '<button class="crm-link" type="button" data-crm-act="fix-phone" data-id="' + h(d.id) + '">Change number</button>'));
    right += panel('v2-accent-green', 'Driver wants to proceed', a.wants_at ? 'Recorded' : null,
      a.wants_at ? '<p class="crm-note">Recorded by ' + h(a.wants_by || '—') + ' on ' + h(fmtDate(a.wants_at)) + '. This is the proposed Meta pre-screen signal; nothing is sent to Meta until Phase 5.</p>'
        : '<p class="crm-note">Record it only after the driver hears the OTR lease position and agrees to continue, before screening.</p>');
    right += panel('v2-accent-red', 'Record an outcome', null, '<p class="crm-note">Ending an attempt (who decided, the reason, the stage) and transfers between Carl and Ray arrive in Phase 3. A missed call never closes an attempt.</p>');
    o += '<div class="crm-grid-2 crm-profile"><div class="crm-stack">' + left + '</div><div class="crm-stack">' + right + '</div></div>';
    return o;
  }
  async function loadProfile(driverId) {
    if (profileCache[driverId]) return profileCache[driverId];
    const ids = attemptsOf(driverId).map(a => a.id);
    const [acts, ms] = await Promise.all([
      sb.from('crm_activities').select('id,attempt_id,at,actor_name,kind,body').eq('driver_id', driverId).order('at', { ascending: false }).limit(300),
      ids.length ? sb.from('crm_attempt_milestones').select('attempt_id,milestone,at,by_name').in('attempt_id', ids).order('at', { ascending: true }) : Promise.resolve({ data: [] }),
    ]);
    if (acts.error || ms.error) throw (acts.error || ms.error);
    return (profileCache[driverId] = { acts: acts.data || [], ms: ms.data || [] });
  }

  /* ════════════════════════ LATER-PHASE PAGES (honest) ════════════════════════ */
  function later(title, phase, what) {
    return head(h(title), 'Arrives in ' + phase) + '<div class="crm-banner"><b>Not built yet.</b> ' + what + '</div>';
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
          : '<p>' + h(assign[s.assign_mode] || s.assign_mode) + '</p>') + ' ' + pill('amber', 'To confirm with VGN') + '</div>'
        + '<div class="crm-set"><h3>Working timezone</h3><p>' + h(s.timezone || TZ) + ': callbacks, next-day reminders and reports.</p></div>'
        + '<div class="crm-set"><h3>Document follow-up</h3><p>Next day at ' + h(s.doc_reminder_hour) + ':00 if documents are still missing.</p></div>')
      + panel('v2-accent-amber', 'Integrations', null,
        '<div class="crm-set"><h3>Website intake</h3>' + pill(mode[0], mode[1]) + (s.test_mode ? ' ' + pill('amber', 'Test mode on') : '') + '</div>'
        + '<div class="crm-set"><h3>Phone and messaging</h3><p>Google Voice for recruiter calls. Automated texts need a business provider (Phase 5).</p></div>'
        + '<div class="crm-set"><h3>Meta Conversions API</h3><p>Phase 5, test mode first.</p></div>')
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
        + '<div class="crm-row2">' + field('Full name', '<input class="v2-input" name="name" required maxlength="120" autocomplete="off"/>') + field('Phone', '<input class="v2-input" name="phone" required maxlength="20" inputmode="tel" autocomplete="off"/>') + '</div>'
        + '<div class="crm-row2">' + field('Original source', '<select class="v2-select" name="source">' + SOURCES.map(s => '<option>' + s + '</option>').join('') + '</select>')
        + field('Owner', '<select class="v2-select" name="owner">' + names.map(n => '<option' + (n === me ? ' selected' : '') + '>' + h(n) + '</option>').join('') + '</select>') + '</div>'
        + '<div data-show="meta">' + field('Meta lead ID (from the Instant Form)', '<input class="v2-input" name="metaLeadId" maxlength="40"/>', 'Kept so the pre-screen signal can be matched later.') + '</div>'
        + '<label class="crm-check"><input type="checkbox" name="smsConsent" value="1"/> Driver gave written consent to automated texts</label>'
        + '<p class="crm-note">Without it the driver can still be called, but will never get automated outreach.</p>'
        + field('Note (optional)', '<input class="v2-input" name="note" maxlength="200"/>'),
      ok: 'Add lead',
      onChange: f => { f.querySelector('[data-show=meta]').hidden = f.source.value !== 'Meta'; },
      validate: v => (!v.name.trim() ? 'Enter the driver’s name.' : String(v.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').length !== 10 ? 'Enter a 10-digit US phone number.' : null),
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

  /* ════════════════════════ RENDER + ROUTING ════════════════════════ */
  let _c = null, _page = null, _seq = 0;
  async function render(c, page) {
    _c = c; _page = page;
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
      : p === 'crm-free' ? later('Free leads', 'Phase 3', 'Inactive drivers who reply, or reach day 30, will appear here for Carl or Ray to claim. The first claim starts a new attempt and keeps the earlier history.')
      : p === 'crm-outreach' ? later('Inactive outreach', 'Phase 5', 'Automated SMS and email to inactive drivers with consent, in test mode first, through a business messaging provider, never the Google Voice line.')
      : p === 'crm-reports' ? later('Recruiting reports', 'Phase 4', 'Weekly losses with reasons and who decided, stage conversion, current waits and results by original source, all from the same records as the desk.')
      : p === 'crm-meta' ? later('Meta feedback', 'Phase 5', 'The “Driver wants to proceed” signal is already recorded on each profile. Sending it to Meta, test receipts first, comes in Phase 5.')
      : desk();
    _c.innerHTML = '<div class="v2-region crm-root">' + html + '</div>';
    const t = document.getElementById('page-title'); if (t) t.textContent = title(p);
  }
  async function refresh() { profileCache = {}; await load(true); if (_page) { draw(); if (_page === 'crm-driver' && S.driverId) { try { await loadProfile(S.driverId); draw(); } catch (e) { } } } }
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
    if (e.key === 'Enter' && e.target.matches && e.target.matches('tr[data-crm-driver]')) openDriver(e.target.dataset.crmDriver, e.target.dataset.from);
  });
  document.addEventListener('input', e => {
    if (e.target.dataset && e.target.dataset.crmInput === 'q') { S.q = e.target.value; const pos = e.target.selectionStart; draw(); const i = document.querySelector('[data-crm-input=q]'); if (i) { i.focus(); i.setSelectionRange(pos, pos); } }
  });
  document.addEventListener('change', async e => {
    if (e.target.dataset && e.target.dataset.crmChange === 'assign') {
      const { error } = await sb.from('crm_settings').update({ assign_mode: e.target.value, updated_at: new Date().toISOString() }).eq('id', 1);
      toast(error ? 'Could not save: ' + error.message : 'New website lead owner rule saved.', !!error); await refresh();
    }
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

  window.CRM = { render, syncNav, hashFor, applyHash, applyStartHash, title, openDriver, refresh, _state: S };
})();
