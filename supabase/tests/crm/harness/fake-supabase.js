/* Stand-in for js/supabase.min.js, for checking the CRM screens in a browser.
   NO network: an in-memory database with fictional CRM rows. The CRM rule
   functions are simplified copies of 023_crm_core.sql (the real ones were tested
   in the database). Pick the signed-in person with ?as=admin|carl|ray|disp. */
(function () {
  'use strict';
  const as = (new URLSearchParams(location.search).get('as') || 'admin').toLowerCase();
  const USERS = {
    admin: { id: 'u-admin', email: 'admin@example.test', role: 'admin', staff: 'Morgan' },
    admin2: { id: 'u-admin2', email: 'admin2@example.test', role: 'admin' },
    carl:  { id: 'u-carl',  email: 'carl@example.test',  role: 'dispatcher', crm: 'Carl' },
    ray:   { id: 'u-ray',   email: 'ray@example.test',   role: 'dispatcher', crm: 'Ray' },
    disp:  { id: 'u-disp',  email: 'disp@example.test',  role: 'dispatcher' },
  };
  const ME = USERS[as] || USERS.admin;
  const KEY = 'fake_crm_db_v7';
  const now = () => Date.now();
  const iso = t => new Date(t).toISOString();
  const H = 3600e3, D = 24 * H;
  let seq = 1;
  const id = p => p + '-' + (seq++) + '-' + Math.random().toString(36).slice(2, 6);

  function seed() {
    const db = { crm_team: [{ user_id: 'u-carl', display_name: 'Carl', active: true }, { user_id: 'u-ray', display_name: 'Ray', active: true }],
      crm_drivers: [], crm_applications: [], crm_attempts: [], crm_attempt_milestones: [], crm_activities: [], crm_tasks: [],
      crm_settings: [{ id: 1, intake_mode: 'test_only', test_mode: true, assign_mode: 'claim', timezone: 'America/Chicago', doc_reminder_hour: 9,
        test_result_hours: 48, return_days: 30, outreach_mode: 'test', outreach_cadence: [{ day: 1, ch: 'sms' }, { day: 7, ch: 'email' }, { day: 14, ch: 'sms' }, { day: 29, ch: 'sms' }],
        outreach_hour_from: 9, outreach_hour_to: 18, meta_mode: 'test', meta_share_website: false }],
      crm_outreach_messages: [], crm_consent_log: [], crm_meta_events: [],
      crm_staff_names: [{ user_id: 'u-admin', display_name: 'Morgan' }],
      appSeq: 1001 };
    const mk = (name, phone, source, intake, owner, path) => {
      const t0 = now() - path[0][1];
      const drv = { id: id('drv'), full_name: name, phone, state: null, years_experience: null, otr_interest: null, phone_bad: false, sms_consent: intake === 'form', sms_opt_out: false, email_opt_out: false, review_with: null, is_test: true, created_at: iso(t0) };
      const app = { id: id('app'), ref: 'APP-' + db.appSeq++, driver_id: drv.id, lead_id: null, source, intake, meta_lead_id: null, preference: null, program: null, received_at: iso(t0), is_test: true, created_by: intake === 'manual' ? (owner || 'u-admin') : null };
      const att = { id: id('att'), application_id: app.id, driver_id: drv.id, n: 1, owner_id: owner, milestone: 'app_received', milestone_at: iso(t0), status: 'open', wants_at: null, wants_by: null, is_test: true, created_at: iso(t0) };
      db.crm_drivers.push(drv); db.crm_applications.push(app); db.crm_attempts.push(att);
      const who = db.crm_team.find(t => t.user_id === owner)?.display_name || 'System';
      db.crm_activities.push({ id: id('act'), attempt_id: att.id, driver_id: drv.id, at: iso(t0), actor_name: intake === 'form' ? 'System' : who, kind: 'intake', body: (intake === 'form' ? 'Application received from the FleetGuards form' : 'Lead entered manually') + ' · source ' + source });
      path.forEach(([ms, ago]) => {
        db.crm_attempt_milestones.push({ attempt_id: att.id, milestone: ms, at: iso(now() - ago), by_name: ms === 'app_received' ? 'System' : who });
        if (ms !== 'app_received') { att.milestone = ms; att.milestone_at = iso(now() - ago); db.crm_activities.push({ id: id('act'), attempt_id: att.id, driver_id: drv.id, at: iso(now() - ago), actor_name: who, kind: 'milestone', body: ms }); }
        if (ms === 'first_conv') { att.wants_at = iso(now() - ago); att.wants_by = who; }
      });
      return att;
    };
    mk('Test Indeed Driver', '+15550101001', 'Indeed', 'form', 'u-ray', [['app_received', 2 * H]]);
    const ap1 = mk('Amir Price', '+15550101187', 'Indeed', 'manual', 'u-carl', [['app_received', 20 * H]]);
    db.crm_applications.find(x => x.id === ap1.application_id).created_by = 'u-ray';   // Ray added it for Carl
    const e = mk('Elliot Reed', '+15550107781', 'Indeed', 'manual', 'u-carl', [['app_received', 50 * H], ['first_conv', 30 * H], ['docs_requested', 30 * H]]);
    db.crm_tasks.push({ id: id('tsk'), attempt_id: e.id, driver_id: e.driver_id, owner_id: 'u-carl', kind: 'docs', label: 'Follow up on documents', due_at: iso(now() - 6 * H), status: 'open', milestone: 'docs_requested' });
    const s = mk('Sofia Hayes', '+15550106624', 'Craigslist', 'form', 'u-ray', [['app_received', 26 * H], ['first_conv', 22 * H]]);
    s.wants_at = null;
    db.crm_tasks.push({ id: id('tsk'), attempt_id: s.id, driver_id: s.driver_id, owner_id: 'u-ray', kind: 'callback', label: 'Call back (promised)', due_at: iso(now() + 3 * H), status: 'open', milestone: null });
    mk('Maya Collins', '+15550102231', 'Meta', 'form', 'u-ray', [['app_received', 6 * D], ['first_conv', 6 * D - H], ['docs_requested', 6 * D - H], ['mvr_review', 5 * D]]);
    // Phase 3 states
    const z = mk('Zion Harris', '+15550104410', 'Indeed', 'form', 'u-carl', [['app_received', 9 * D], ['first_conv', 9 * D], ['docs_requested', 9 * D], ['mvr_review', 8 * D], ['mvr_approved', 7 * D], ['ch_pending', 7 * D], ['ch_cleared', 5 * D], ['dt_scheduled', 4 * D], ['dt_completed', 50 * H]]);
    z.test_done_at = iso(now() - 50 * H); z.qualified_at = iso(now() - 7 * D); z.qualified_by = 'Carl';
    db.crm_tasks.push({ id: id('tsk'), attempt_id: z.id, driver_id: z.driver_id, owner_id: 'u-carl', kind: 'test_result', label: 'Check drug-test result with provider', due_at: iso(now() - 2 * H), status: 'open', milestone: 'dt_completed' });
    const av = mk('Avery Lane', '+15550104567', 'Referral', 'manual', 'u-ray', [['app_received', 14 * D], ['first_conv', 14 * D], ['docs_requested', 14 * D], ['mvr_review', 13 * D], ['mvr_approved', 12 * D], ['ch_pending', 12 * D], ['ch_cleared', 10 * D], ['dt_scheduled', 10 * D], ['dt_completed', 9 * D], ['dt_cleared', 7 * D], ['orientation', 2 * D]]);
    av.appt_at = iso(now() + 2 * D);
    const end = (att, reason, by, rec, daysAgo, closed) => Object.assign(att, { status: closed ? 'closed' : 'inactive', exit_milestone: att.milestone, exit_at: iso(now() - daysAgo * D), exit_reason: reason, exit_decided_by: by, exit_recorded_by: rec, exit_owner_id: att.owner_id, return_at: closed ? null : iso(now() + (30 - daysAgo) * D), is_free: false });
    const rf = mk('Riley Foster', '+15550101290', 'Direct', 'manual', 'u-carl', [['app_received', 20 * D], ['first_conv', 19 * D]]);
    end(rf, 'changed_mind', 'Driver', 'Carl', 14); Object.assign(rf, { is_free: true, free_at: iso(now() - 3 * H), free_why: 'Got back in touch' });
    db.crm_activities.push({ id: id('act'), attempt_id: rf.id, driver_id: rf.driver_id, at: iso(now() - 3 * H), actor_name: 'Ray', kind: 'reply', body: 'Driver got back in touch: “Ready to look at the lease now”' });
    const lg = mk('Lewis Grant', '+15550107712', 'Referral', 'manual', 'u-ray', [['app_received', 12 * D], ['first_conv', 11 * D], ['docs_requested', 11 * D]]);
    end(lg, 'other_offer', 'Driver', 'Ray', 10);
    const nr = mk('Noah Rivers', '+15550109921', 'Direct', 'manual', 'u-carl', [['app_received', 9 * D], ['first_conv', 9 * D], ['docs_requested', 9 * D], ['mvr_review', 8 * D]]);
    end(nr, 'mvr_declined', 'VGN', 'Carl', 3, true); nr.outreach_state = 'excluded';
    // Phase 5: outreach + Meta states
    const drvOf = a => db.crm_drivers.find(d => d.id === a.driver_id);
    const msg = (a, ch, day, status, reason, sentAgo) => db.crm_outreach_messages.push({ id: id('msg'), attempt_id: a.id, driver_id: a.driver_id, channel: ch, day, due_at: iso(new Date(a.exit_at).getTime() + day * D), status, reason: reason || null, provider: status === 'sent_test' ? 'fake' : null, sent_at: status === 'sent_test' ? iso(now() - sentAgo) : null });
    Object.assign(drvOf(lg), { sms_consent: true, email: 'lewis.grant@example.com', email_consent: true });
    lg.outreach_state = 'enrolled';
    msg(lg, 'sms', 1, 'sent_test', null, 9 * D); msg(lg, 'email', 7, 'sent_test', null, 3 * D); msg(lg, 'sms', 14, 'scheduled'); msg(lg, 'sms', 29, 'scheduled');
    db.crm_consent_log.push({ driver_id: lg.driver_id, channel: 'email', change: 'consent', source: 'driver gave email on the phone', at: iso(now() - 11 * D), by_name: 'Ray' });
    Object.assign(drvOf(rf), { sms_consent: true }); rf.outreach_state = 'stopped';
    msg(rf, 'sms', 1, 'sent_test', null, 13 * D); msg(rf, 'sms', 14, 'suppressed', 'driver replied'); msg(rf, 'sms', 29, 'suppressed', 'driver replied');
    const gk = mk('Grace Kim', '+15550103344', 'Craigslist', 'manual', 'u-ray', [['app_received', 5 * D], ['first_conv', 4 * D]]);
    end(gk, 'stopped_responding', 'Unknown', 'Ray', 2); gk.outreach_state = 'not_eligible';
    const rl = mk('Real Driver Example', '+15550103355', 'Indeed', 'form', 'u-ray', [['app_received', 6 * D], ['first_conv', 5 * D]]);
    end(rl, 'lease_later', 'Driver', 'Ray', 1); rl.is_test = false; db.crm_drivers.find(d => d.id === rl.driver_id).is_test = false;
    const jb = mk('Jordan Blake', '+15550105566', 'Meta', 'manual', 'u-carl', [['app_received', 3 * D], ['first_conv', 2 * D]]);
    db.crm_applications.find(a => a.id === jb.application_id).meta_lead_id = '120211234567890';
    const ev = (a, type, t) => { const ap = db.crm_applications.find(x => x.id === a.application_id); db.crm_meta_events.push({ id: ap.ref + ':' + type, application_id: ap.id, attempt_id: a.id, event_type: type, event_time: t, delivery: 'pending', tries: 0, last_error: null, test_receipt: null }); };
    ev(jb, 'Lead', iso(now() - 3 * D)); ev(jb, 'DriverWantsToProceed', jb.wants_at);
    db.crm_attempts.filter(a => a.wants_at && a !== jb).forEach(a => ev(a, 'DriverWantsToProceed', a.wants_at));
    // New leads nobody owns yet ("Nobody — first to claim")
    mk('Avery Newlead', '+15550108801', 'Indeed', 'form', null, [['app_received', 58 * 60e3]]);
    mk('Blake Newlead', '+15550108802', 'Indeed', 'form', null, [['app_received', 2 * D]]);
    mk('Casey Walkin', '+15550108803', 'Phone call', 'manual', null, [['app_received', 25 * 60e3]]);   // added by the admin, no owner
    return db;
  }
  let DB; try { DB = JSON.parse(localStorage.getItem(KEY)); } catch (e) { DB = null; }
  if (!DB) DB = seed();
  const save = () => localStorage.setItem(KEY, JSON.stringify(DB));
  save();
  window.__fakeReset = () => { localStorage.removeItem(KEY); location.reload(); };
  window.__fakeDB = () => DB;

  const canRead = () => ME.role === 'admin' || !!ME.crm;
  const nameOf = uid => uid ? ((DB.crm_team.find(t => t.user_id === uid) || DB.crm_staff_names.find(t => t.user_id === uid) || {}).display_name || (Object.values(USERS).find(u => u.id === uid && u.role === 'admin') ? 'Admin' : null)) : null;
  const actor = () => ME.crm || (ME.role === 'admin' ? nameOf(ME.id) || 'Admin' : 'System');
  const CRM_TABLES = new Set(['crm_team', 'crm_drivers', 'crm_applications', 'crm_attempts', 'crm_attempt_milestones', 'crm_activities', 'crm_tasks', 'crm_settings', 'crm_outreach_messages', 'crm_consent_log', 'crm_meta_events', 'crm_staff_names']);

  function builder(table) {
    const st = { filters: [], order: null, limit: null, single: false, maybe: false, op: 'select', vals: null };
    const b = {
      select() { return b; }, order(c, o) { st.order = [c, !(o && o.ascending === false)]; return b; }, limit(n) { st.limit = n; return b; },
      eq(c, v) { st.filters.push(r => r[c] === v); return b; }, neq(c, v) { st.filters.push(r => r[c] !== v); return b; },
      in(c, l) { st.filters.push(r => l.includes(r[c])); return b; }, is(c, v) { st.filters.push(r => (r[c] ?? null) === v); return b; },
      gte(c, v) { st.filters.push(r => r[c] >= v); return b; }, lte(c, v) { st.filters.push(r => r[c] <= v); return b; },
      not() { return b; }, or() { return b; }, ilike() { return b; }, range() { return b; }, match() { return b; },
      single() { st.single = true; return b; }, maybeSingle() { st.single = true; st.maybe = true; return b; },
      insert(v) { st.op = 'insert'; st.vals = v; return b; }, update(v) { st.op = 'update'; st.vals = v; return b; }, delete() { st.op = 'delete'; return b; }, upsert(v) { st.op = 'insert'; st.vals = v; return b; },
      then(res, rej) { return new Promise(r => setTimeout(r, 15)).then(() => run()).then(res, rej); },
    };
    function run() {
      if (table === 'profiles') { const row = { role: ME.role, banned_at: null, id: ME.id, email: ME.email }; return st.single ? { data: row, error: null } : { data: [row], error: null }; }
      if (!CRM_TABLES.has(table)) return st.single ? { data: null, error: null } : { data: [], error: null, count: 0 };
      if (!canRead()) return st.single ? { data: null, error: null } : { data: [], error: null };   // RLS: nothing visible
      let rows = (DB[table] || []).filter(r => st.filters.every(f => f(r)));
      if (st.op === 'update') {
        if (table !== 'crm_settings' || ME.role !== 'admin') return { data: null, error: { message: 'new row violates row-level security policy' } };
        rows.forEach(r => Object.assign(r, st.vals)); save(); return { data: rows, error: null };
      }
      if (st.op !== 'select') return { data: null, error: { message: 'permission denied' } };
      if (st.order) { const [c, asc] = st.order; rows = rows.slice().sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1)); }
      if (st.limit) rows = rows.slice(0, st.limit);
      rows = JSON.parse(JSON.stringify(rows));
      return st.single ? { data: rows[0] || null, error: null } : { data: rows, error: null };
    }
    return b;
  }

  /* simplified CRM rules (see 023_crm_core.sql for the real ones) */
  const ORDER = ['app_received', 'first_conv', 'docs_requested', 'mvr_review', 'mvr_approved', 'ch_pending', 'ch_cleared', 'dt_scheduled', 'dt_completed', 'dt_cleared', 'orientation'];
  const err = m => ({ data: null, error: { message: m } });
  const att = i => DB.crm_attempts.find(a => a.id === i);
  const log = (a, kind, body) => DB.crm_activities.push({ id: id('act'), attempt_id: a.id, driver_id: a.driver_id, at: iso(now()), actor_name: actor(), kind, body });
  function setMs(a, to, extra) {
    if (ORDER.indexOf(to) !== ORDER.indexOf(a.milestone) + 1) throw new Error('Cannot move from "' + a.milestone + '" to "' + to + '". Record each step in order.');
    a.milestone = to; a.milestone_at = iso(now());
    DB.crm_attempt_milestones.push({ attempt_id: a.id, milestone: to, at: iso(now()), by_name: actor() });
    DB.crm_tasks.filter(t => t.attempt_id === a.id && t.status === 'open' && t.milestone && t.milestone !== to).forEach(t => { t.status = 'done'; });
    log(a, 'milestone', to + (extra ? ' · ' + extra : ''));
  }
  function nextDay9(t) { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(t)); const o = {}; p.forEach(x => o[x.type] = x.value); const g = Date.UTC(+o.year, +o.month - 1, +o.day + 1, 9 + 6, 0); return iso(g); }
  function docsTask(a) { if (DB.crm_tasks.some(t => t.attempt_id === a.id && t.kind === 'docs' && t.status === 'open')) return; DB.crm_tasks.push({ id: id('tsk'), attempt_id: a.id, driver_id: a.driver_id, owner_id: a.owner_id, kind: 'docs', label: 'Follow up on documents', due_at: nextDay9(now()), status: 'open', milestone: 'docs_requested' }); }
  /* Phase 5 (simplified copies of 027_crm_phase5.sql) */
  const drv = i => DB.crm_drivers.find(d => d.id === i);
  const settings = () => DB.crm_settings[0];
  function suppress(attId, drvId, ch, reason) {
    DB.crm_outreach_messages.filter(m => m.status === 'scheduled' && (!attId || m.attempt_id === attId) && (!drvId || m.driver_id === drvId) && (!ch || m.channel === ch)).forEach(m => { m.status = 'suppressed'; m.reason = reason; });
  }
  function block(a, ch) {
    if (!a) return 'attempt removed'; const d = drv(a.driver_id);
    if (a.status === 'closed') return 'closed by VGN'; if (a.status !== 'inactive') return 'attempt is open';
    if (a.claimed_by) return 'claimed by ' + a.claimed_by;
    if (DB.crm_activities.some(x => x.attempt_id === a.id && x.kind === 'reply')) return 'driver replied';
    if (DB.crm_attempts.some(o => o.driver_id === a.driver_id && o.status === 'open')) return 'driver has an open attempt';
    if (ch === 'sms') { if (d.phone_bad) return 'wrong number'; if (d.sms_opt_out) return 'opted out of texts'; if (!d.sms_consent) return 'no text consent'; }
    else { if (!d.email) return 'no email address'; if (d.email_opt_out) return 'opted out of email'; if (!d.email_consent) return 'no email consent'; }
    return null;
  }
  function body(a, ch) {
    const d = drv(a.driver_id), t = DB.crm_team.find(x => x.user_id === (a.exit_owner_id || a.owner_id)), first = d.full_name.split(' ')[0];
    return ch === 'sms' ? 'Hi ' + first.slice(0, 15) + ', it\'s ' + ((t && t.display_name) || 'the team').slice(0, 12) + ' at VGN Trucking. Still interested in driving with us? Trucks are ready. Reply YES for a call, or STOP to opt out.'
      : 'Subject: Still interested in driving with VGN Trucking?\n\nHi ' + first + ',\n\n' + ((t && t.display_name) || 'The team') + ' here from VGN Trucking. You applied to drive with us a few weeks ago. If you are ready to take another look, reply to this email and we will call you.\n\nIf you would rather not hear from us, reply STOP and we will not email you again.\n\nVGN Trucking recruiting';
  }
  function metaEvent(a, type, t) {
    const ap = DB.crm_applications.find(x => x.id === a.application_id), evId = ap.ref + ':' + type;
    if (!DB.crm_meta_events.some(e => e.id === evId)) DB.crm_meta_events.push({ id: evId, application_id: ap.id, attempt_id: a.id, event_type: type, event_time: t || iso(now()), delivery: 'pending', tries: 0, last_error: null, test_receipt: null });
  }
  function elig(e) {
    const ap = DB.crm_applications.find(x => x.id === e.application_id), s = settings();
    if (ap.share_status === 'no') return { code: 'withheld', label: 'Withheld: sharing was refused for this lead' };
    if (ap.meta_lead_id) return { code: 'ready', label: 'Ready (Instant Form lead ' + ap.meta_lead_id + ')' };
    if (ap.intake === 'form') {
      if (!s.meta_share_website) return { code: 'withheld', label: 'Withheld: website sharing not confirmed by VGN yet' };
      if (!ap.meta_fbc && !ap.meta_fbp) return { code: 'needs_match', label: 'Needs match data: no Meta click or browser ID on this application' };
      return { code: 'ready', label: 'Ready (website, Meta click/browser ID)' };
    }
    if (ap.source === 'Meta') return { code: 'needs_match', label: 'Needs the Instant Form lead ID' };
    return { code: 'internal', label: 'Internal only: ' + ap.source + ' lead, never sent to Meta' };
  }
  function fakeHash(s) { let h1 = 0x811c9dc5, out = ''; for (let k = 0; k < 8; k++) { for (const c of s + k) h1 = Math.imul(h1 ^ c.charCodeAt(0), 16777619) >>> 0; out += h1.toString(16).padStart(8, '0'); } return out; }
  function payload(e) {
    const ap = DB.crm_applications.find(x => x.id === e.application_id), d = drv(ap.driver_id), ud = { ph: [fakeHash(d.phone.replace(/\D/g, ''))] };
    if (ap.meta_fbc) ud.fbc = ap.meta_fbc; if (ap.meta_fbp) ud.fbp = ap.meta_fbp; if (ap.meta_lead_id) ud.lead_id = ap.meta_lead_id;
    return { event_name: e.event_type, event_time: Math.floor(new Date(e.event_time).getTime() / 1000), event_id: e.id, action_source: 'system_generated', user_data: ud, custom_data: { lead_event_source: 'FleetGuards CRM', event_source: 'crm' } };
  }
  const RPC = {
    crm_set_contact: p => {
      const d = drv(p.p_driver), em = p.p_email ? String(p.p_email).trim().toLowerCase() : null;
      if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new Error('That email address does not look right.');
      if (p.p_allowed == null) { if (p.p_channel !== 'email' || !em) throw new Error('Enter the email address.'); d.email = em; return { msg: 'Email saved. Emails are sent only after the driver agrees.' }; }
      if (!String(p.p_source || '').trim()) throw new Error('Say where this came from, e.g. "driver said on the phone, Dec 4".');
      if (p.p_channel === 'email' && em) d.email = em;
      const was = p.p_channel === 'sms' ? d.sms_opt_out : d.email_opt_out;
      if (p.p_allowed) {
        if (p.p_channel === 'sms') { if (d.phone_bad) throw new Error('This number is marked wrong. Correct the phone first.'); d.sms_consent = true; d.sms_opt_out = false; }
        else { if (!d.email) throw new Error('Add an email address first.'); d.email_consent = true; d.email_opt_out = false; }
      } else { if (p.p_channel === 'sms') d.sms_opt_out = true; else d.email_opt_out = true; suppress(null, d.id, p.p_channel, p.p_channel === 'sms' ? 'opted out of texts' : 'opted out of email'); }
      DB.crm_consent_log.push({ driver_id: d.id, channel: p.p_channel, change: p.p_allowed ? (was ? 'optin' : 'consent') : 'optout', source: p.p_source, at: iso(now()), by_name: actor() });
      return { msg: p.p_allowed ? (p.p_channel === 'sms' ? 'Texts' : 'Emails') + ' allowed. Recorded with the source.' : 'Opted out. Queued messages on that channel are cancelled.' };
    },
    crm_outreach_preview: p => { const a = att(p.p_attempt); return { sms: { block: block(a, 'sms'), body: body(a, 'sms') }, email: { block: block(a, 'email'), body: body(a, 'email') } }; },
    crm_outreach_simulate: p => {
      if (settings().outreach_mode !== 'test') throw new Error('Simulation works only while outreach is in test mode.');
      const a = att(p.p_attempt); if (!a.is_test) throw new Error('Simulation works only on TEST records, never on a real driver.');
      if (p.p_kind === 'stop') { const d = drv(a.driver_id); d.sms_opt_out = true; suppress(null, d.id, 'sms', 'opted out of texts'); DB.crm_consent_log.push({ driver_id: d.id, channel: 'sms', change: 'optout', source: 'Replied STOP (simulated)', at: iso(now()), by_name: 'System' }); log(a, 'consent', 'Opted out of texts: replied STOP (simulated)'); return { msg: 'Simulated STOP: texts are off for this driver. Email is unchanged.' }; }
      return RPC.crm_record_reply({ p_attempt: a.id, p_text: 'Yes, call me (simulated reply)' });
    },
    crm_outreach_tick: () => {
      if (ME.role !== 'admin') throw new Error('Admins only.');
      const s = settings(); if (s.outreach_mode !== 'test') throw new Error('Outreach is off. Switch it to test mode in CRM settings first.');
      let en = 0, sent = 0, sup = 0;
      DB.crm_attempts.filter(a => a.status === 'inactive' && (!a.outreach_state || a.outreach_state === 'none') && !a.claimed_by && a.is_test).forEach(a => {
        let n = 0; s.outreach_cadence.forEach(c => { const due = new Date(a.exit_at).getTime() + c.day * D; if (due > now() && !block(a, c.ch)) { DB.crm_outreach_messages.push({ id: id('msg'), attempt_id: a.id, driver_id: a.driver_id, channel: c.ch, day: c.day, due_at: iso(due), status: 'scheduled', reason: null, provider: null, sent_at: null }); n++; } });
        a.outreach_state = n ? 'enrolled' : 'not_eligible'; if (n) en++;
      });
      DB.crm_outreach_messages.filter(m => m.status === 'scheduled' && new Date(m.due_at).getTime() <= now()).forEach(m => { const b = block(att(m.attempt_id), m.channel); if (b) { m.status = 'suppressed'; m.reason = b; sup++; } else { m.status = 'sent_test'; m.provider = 'fake'; m.sent_at = iso(now()); sent++; } });
      return { outreach_enrolled: en, outreach_sent_test: sent, outreach_suppressed: sup };
    },
    crm_meta_list: () => DB.crm_meta_events.slice().sort((a, b) => (a.event_time < b.event_time ? 1 : -1)).map(e => { const ap = DB.crm_applications.find(x => x.id === e.application_id), d = drv(ap.driver_id); return { ...e, ref: ap.ref, source: ap.source, intake: ap.intake, driver_id: d.id, driver: d.full_name, eligibility: elig(e), payload: payload(e) }; }),
    crm_meta_send_test: p => {
      if (settings().meta_mode !== 'test') throw new Error('Meta feedback is switched off in CRM settings.');
      const e = DB.crm_meta_events.find(x => x.id === p.p_event); if (!e) throw new Error('Event not found.');
      if (e.delivery === 'accepted_test') return { msg: 'Already accepted by the test transport. A repeat would carry the same event ID, so Meta would count it once.' };
      const el = elig(e); if (el.code !== 'ready') throw new Error('Not sent. ' + el.label);
      e.tries++;
      if (p.p_simulate_failure) { e.delivery = 'failed'; e.last_error = 'Timeout (simulated)'; return { msg: 'Simulated timeout. A retry reuses event ID ' + e.id + '.' }; }
      e.delivery = 'accepted_test'; e.last_error = null; e.test_receipt = 'FAKE-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14);
      return { msg: 'Accepted by the test transport. Nothing was sent to Meta. Event ID ' + e.id + '.' };
    },
    crm_whoami: () => ({ can_read: canRead(), is_admin: ME.role === 'admin', name: ME.crm || null, member: !!ME.crm }),
    crm_add_manual_lead: p => {
      const digits = String(p.p_phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
      if (digits.length !== 10) throw new Error('Enter a 10-digit US phone number.');
      const phone = '+1' + digits, match = DB.crm_drivers.find(d => d.phone === phone);
      const owner = (DB.crm_team.find(t => t.display_name === p.p_owner_name) || DB.crm_team.find(t => t.display_name === ME.crm) || {}).user_id || null;
      const drv = { id: id('drv'), full_name: p.p_name, phone, email: null, phone_bad: false, sms_consent: !!p.p_sms_consent, sms_opt_out: false, email_consent: false, email_opt_out: false, review_with: match ? match.id : null, is_test: true, created_at: iso(now()) };
      const app = { id: id('app'), ref: 'APP-' + DB.appSeq++, driver_id: drv.id, source: p.p_source, intake: 'manual', meta_lead_id: p.p_meta_lead_id, received_at: iso(now()), is_test: true, created_by: ME.id };
      const a = { id: id('att'), application_id: app.id, driver_id: drv.id, n: 1, owner_id: owner, milestone: 'app_received', milestone_at: iso(now()), status: 'open', is_test: true, created_at: iso(now()) };
      DB.crm_drivers.push(drv); DB.crm_applications.push(app); DB.crm_attempts.push(a);
      DB.crm_attempt_milestones.push({ attempt_id: a.id, milestone: 'app_received', at: iso(now()), by_name: actor() });
      log(a, 'intake', 'Lead entered manually · source ' + p.p_source + (p.p_note ? ' · ' + p.p_note : ''));
      if (match) log(a, 'flag', 'Same phone as ' + match.full_name + ' — flagged for review, not merged');
      if (p.p_meta_lead_id) metaEvent(a, 'Lead');
      return { ref: app.ref, driver_id: drv.id, attempt_id: a.id, review_with: match ? match.full_name : null };
    },
    crm_log_call: p => {
      const a = att(p.p_attempt); if (!a || a.status !== 'open') throw new Error('This attempt is not open.');
      const d = DB.crm_drivers.find(x => x.id === a.driver_id);
      if (d.phone_bad && p.p_result !== 'wrong') throw new Error('This number is flagged as wrong. Correct it before calling.');
      if (p.p_result === 'no_answer') { log(a, 'call', 'No answer — follow-up stays open'); return { msg: 'No answer logged. The follow-up stays open.' }; }
      const cb = when => { if (!when) throw new Error('Pick the date and time you promised.'); DB.crm_tasks.push({ id: id('tsk'), attempt_id: a.id, driver_id: a.driver_id, owner_id: a.owner_id, kind: 'callback', label: 'Call back (promised)', due_at: when, status: 'open', milestone: null }); log(a, 'call', 'Call back promised'); };
      if (p.p_result === 'callback') { cb(p.p_callback_at); return { msg: 'Callback set. It shows in the owner’s queue and the team view.' }; }
      if (p.p_result === 'wrong') { d.phone_bad = true; log(a, 'flag', 'Wrong number — calls and texts blocked until corrected'); return { msg: 'Number flagged.' }; }
      if (p.p_years != null) d.years_experience = p.p_years; if (p.p_otr) d.otr_interest = p.p_otr;
      log(a, 'call', 'Answered' + (p.p_years != null ? ' · ' + p.p_years + ' yrs driving' : '') + (p.p_otr ? ' · OTR lease interest: ' + p.p_otr : ''));
      DB.crm_tasks.filter(t => t.attempt_id === a.id && t.kind === 'callback' && t.status === 'open').forEach(t => { t.status = 'done'; });
      if (a.milestone === 'app_received') setMs(a, 'first_conv');
      if (p.p_outcome === 'proceed' || p.p_outcome === 'proceed_docs') { if (!a.wants_at) { a.wants_at = iso(now()); a.wants_by = actor(); log(a, 'wants', 'Driver wants to proceed (pre-screen conversation outcome)'); metaEvent(a, 'DriverWantsToProceed'); } }
      if (p.p_outcome === 'proceed_docs') { setMs(a, 'docs_requested', 'via IntelliApp, text or email'); docsTask(a); return { msg: 'Documents requested. Follow-up tomorrow 9:00 if missing.' }; }
      if (p.p_outcome === 'callback') { cb(p.p_callback_at); return { msg: 'Conversation recorded and callback set.' }; }
      return { msg: 'Conversation recorded.' };
    },
    crm_request_docs: p => { const a = att(p.p_attempt); if (a.milestone !== 'first_conv') throw new Error('Documents are requested after the first conversation.'); setMs(a, 'docs_requested', 'via IntelliApp, text or email'); docsTask(a); return { msg: 'Documents requested. Follow-up tomorrow 9:00 if missing.' }; },
    crm_record_wants: p => { const a = att(p.p_attempt); if (a.wants_at) return { msg: 'Already recorded.' }; a.wants_at = iso(now()); a.wants_by = actor(); log(a, 'wants', 'Driver wants to proceed (pre-screen conversation outcome)'); metaEvent(a, 'DriverWantsToProceed'); return { msg: 'Recorded: driver wants to proceed.' }; },
    crm_docs_received: p => { setMs(att(p.p_attempt), 'mvr_review', 'documents received'); return { msg: 'Documents received. The document follow-up is resolved; MVR review is next.' }; },
    crm_advance: p => {
      const a = att(p.p_attempt); if (!a || a.status !== 'open') throw new Error('This attempt is not open.');
      if (['mvr_approved', 'ch_cleared', 'dt_cleared'].includes(p.p_to) && !p.p_confirmed) throw new Error('This step needs an explicit confirmation.');
      if (['dt_scheduled', 'dt_completed', 'orientation'].includes(p.p_to) && !p.p_when) throw new Error('Pick the date and time.');
      if (p.p_to === 'dt_completed' && new Date(p.p_when).getTime() > now() + 5 * 60e3) throw new Error('The completion time cannot be in the future.');
      setMs(a, p.p_to);
      if (p.p_to === 'mvr_approved') { const d = DB.crm_drivers.find(x => x.id === a.driver_id); if (p.p_years != null) d.years_experience = p.p_years; if (p.p_otr) d.otr_interest = p.p_otr; if (d.years_experience >= 2 && d.otr_interest === 'yes') { a.qualified_at = iso(now()); a.qualified_by = actor(); } }
      if (p.p_to === 'dt_scheduled') a.test_scheduled_at = p.p_when;
      if (p.p_to === 'dt_completed') { a.test_done_at = p.p_when; DB.crm_tasks.push({ id: id('tsk'), attempt_id: a.id, driver_id: a.driver_id, owner_id: a.owner_id, kind: 'test_result', label: 'Check drug-test result with provider', due_at: iso(new Date(p.p_when).getTime() + 48 * H), status: 'open', milestone: 'dt_completed' }); }
      if (p.p_to === 'orientation') a.appt_at = p.p_when;
      return { msg: p.p_to + ' recorded.' };
    },
    crm_mvr_decision: p => {
      if (!p.p_confirmed) throw new Error('Confirm that VGN reviewed the MVR.');
      const a = att(p.p_attempt); if (a.milestone !== 'mvr_review') throw new Error('The MVR decision comes after the documents are received.');
      if (p.p_approved) return RPC.crm_advance({ p_attempt: a.id, p_to: 'mvr_approved', p_confirmed: true, p_years: p.p_years, p_otr: p.p_otr });
      return RPC.crm_end_attempt({ p_attempt: a.id, p_reason: 'mvr_declined', p_decided_by: 'VGN', p_note: p.p_note });
    },
    crm_end_attempt: p => {
      const a = att(p.p_attempt); if (!a || a.status !== 'open') throw new Error('This attempt is not open.');
      const closed = ['not_qualify', 'mvr_declined'].includes(p.p_reason);
      Object.assign(a, { status: closed ? 'closed' : 'inactive', exit_milestone: a.milestone, exit_at: iso(now()), exit_reason: p.p_reason, exit_decided_by: closed ? 'VGN' : p.p_decided_by, exit_recorded_by: actor(), exit_owner_id: a.owner_id, return_at: closed ? null : iso(now() + 30 * D), is_free: false, outreach_state: closed ? 'excluded' : (a.outreach_state || 'none') });
      DB.crm_tasks.filter(t => t.attempt_id === a.id && t.status === 'open').forEach(t => { t.status = 'cancelled'; });
      log(a, 'exit', 'Attempt ended · ' + p.p_reason + ' · decided by ' + a.exit_decided_by);
      return { msg: closed ? 'Closed by VGN.' : 'Ended. Back in the free queue on day 30.' };
    },
    crm_transfer: p => {
      const a = att(p.p_attempt); const t = DB.crm_team.find(x => x.display_name === p.p_to_name);
      if (!t || t.user_id === a.owner_id) throw new Error('Pick the other recruiter.');
      const from = (DB.crm_team.find(x => x.user_id === a.owner_id) || {}).display_name || 'unassigned';
      a.owner_id = t.user_id; DB.crm_tasks.filter(x => x.attempt_id === a.id && x.status === 'open').forEach(x => { x.owner_id = t.user_id; });
      log(a, 'transfer', 'Transferred from ' + from + ' to ' + t.display_name); return { msg: 'Now owned by ' + t.display_name + '.' };
    },
    crm_record_reply: p => {
      const a = att(p.p_attempt); log(a, 'reply', 'Driver got back in touch' + (p.p_text ? ': “' + p.p_text + '”' : ''));
      suppress(a.id, null, null, 'driver replied'); if (a.outreach_state === 'enrolled') a.outreach_state = 'stopped';
      if (a.status === 'inactive' && !a.claimed_by && !a.is_free) Object.assign(a, { is_free: true, free_at: iso(now()), free_why: 'Got back in touch' });
      return { msg: 'Saved. The driver is in the free queue now.' };
    },
    crm_unclaimed: () => DB.crm_attempts.filter(a => a.status === 'open' && !a.owner_id).map(a => { const ap = DB.crm_applications.find(x => x.id === a.application_id), d = drv(a.driver_id); return { attempt_id: a.id, driver_id: d.id, name: d.full_name, source: ap.source, intake: ap.intake, ref: ap.ref, received_at: ap.received_at, is_test: a.is_test, added_by: ap.intake === 'form' ? null : nameOf(ap.created_by) }; }).sort((x, y) => (x.received_at < y.received_at ? 1 : -1)),
    crm_claim: p => {
      const a = att(p.p_attempt);
      if (a && a.status === 'open') {
        const me = DB.crm_team.find(x => x.display_name === (p.p_owner_name || ME.crm)); if (!me) throw new Error('Pick which recruiter takes this driver.');
        if (a.owner_id) throw new Error('Already claimed by ' + ((DB.crm_team.find(x => x.user_id === a.owner_id) || {}).display_name || 'someone else') + '.');
        a.owner_id = me.user_id; DB.crm_tasks.filter(t => t.attempt_id === a.id && t.status === 'open' && !t.owner_id).forEach(t => { t.owner_id = me.user_id; });
        log(a, 'claim', 'Claimed by ' + me.display_name + ' (new lead, first to claim)'); return { msg: me.display_name + ' owns this new lead now.', attempt_id: a.id, new_lead: true };
      }
      if (a.claimed_by) throw new Error('Already claimed by ' + a.claimed_by + '.');
      if (!a.is_free) throw new Error('This driver is not in the free queue.');
      const who = DB.crm_team.find(x => x.display_name === (p.p_owner_name || ME.crm)); if (!who) throw new Error('Pick which recruiter takes this driver.');
      Object.assign(a, { claimed_by: who.display_name, claimed_at: iso(now()), is_free: false });
      suppress(a.id, null, null, 'claimed by ' + who.display_name); if (a.outreach_state === 'enrolled') a.outreach_state = 'stopped';
      const n = Math.max(...DB.crm_attempts.filter(x => x.application_id === a.application_id).map(x => x.n)) + 1;
      const na = { id: id('att'), application_id: a.application_id, driver_id: a.driver_id, n, owner_id: who.user_id, milestone: 'app_received', milestone_at: iso(now()), status: 'open', is_test: true, created_at: iso(now()) };
      DB.crm_attempts.push(na); DB.crm_attempt_milestones.push({ attempt_id: na.id, milestone: 'app_received', at: iso(now()), by_name: actor() });
      log(na, 'claim', 'Claimed by ' + who.display_name + ' — attempt #' + n); return { msg: who.display_name + ' owns attempt #' + n + '.', attempt_id: na.id };
    },
    crm_report_losses: p => {
      const day = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
      const ownerId = p.p_owner ? (DB.crm_team.find(t => t.display_name === p.p_owner) || {}).user_id : null;
      const x = DB.crm_attempts.filter(a => a.exit_at && day(a.exit_at) >= p.p_from && day(a.exit_at) <= p.p_to && (!ownerId || a.exit_owner_id === ownerId));
      const grp = f => Object.values(x.reduce((m, a) => { const k = f(a); (m[k] = m[k] || { key: k, count: 0, ids: [] }); m[k].count++; m[k].ids.push(a.id); return m; }, {})).sort((a, b) => b.count - a.count);
      const closes = r => r === 'not_qualify' || r === 'mvr_declined';
      return { from: p.p_from, to: p.p_to, total: x.length, eligible: x.filter(a => !closes(a.exit_reason)).length, closed: x.filter(a => closes(a.exit_reason)).length, owner: p.p_owner,
        by_stage: grp(a => a.exit_milestone), by_reason: grp(a => a.exit_reason), by_decider: grp(a => a.exit_decided_by),
        rows: x.map(a => ({ attempt_id: a.id, driver_id: a.driver_id, name: DB.crm_drivers.find(d => d.id === a.driver_id).full_name, stage: a.exit_milestone, reason: a.exit_reason, decided_by: a.exit_decided_by, recorded_by: a.exit_recorded_by,
          owner_at_exit: (DB.crm_team.find(t => t.user_id === a.exit_owner_id) || {}).display_name, exit_at: a.exit_at, return_at: a.return_at, claimed_by: a.claimed_by,
          now: a.status === 'closed' ? 'closed' : a.claimed_by ? 'returned' : a.is_free ? 'free' : 'inactive' })) };
    },
    crm_report_waiting: p => {
      const ownerId = p.p_owner ? (DB.crm_team.find(t => t.display_name === p.p_owner) || {}).user_id : null;
      const o = DB.crm_attempts.filter(a => a.status === 'open' && (!ownerId || a.owner_id === ownerId)).map(a => {
        const ts = DB.crm_tasks.filter(t => t.attempt_id === a.id && t.status === 'open').sort((x, y) => x.due_at > y.due_at ? 1 : -1);
        return { attempt_id: a.id, driver_id: a.driver_id, name: DB.crm_drivers.find(d => d.id === a.driver_id).full_name, milestone: a.milestone, since: a.milestone_at, owner: (DB.crm_team.find(t => t.user_id === a.owner_id) || {}).display_name, n: a.n,
          next_due: ts[0] ? ts[0].due_at : null, next_label: ts[0] ? ts[0].label : null, overdue: [...new Set(ts.filter(t => new Date(t.due_at).getTime() < now()).map(t => t.kind))] };
      });
      const byM = Object.values(o.reduce((m, r) => { const k = r.milestone; (m[k] = m[k] || { key: k, count: 0, oldest: r.since, overdue: 0, ids: [], overdue_ids: [] }); const g = m[k]; g.count++; g.ids.push(r.attempt_id); if (r.since < g.oldest) g.oldest = r.since; if (r.overdue.length) { g.overdue++; g.overdue_ids.push(r.attempt_id); } return m; }, {})).sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
      return { total: o.length, overdue_total: o.filter(r => r.overdue.length).length, by_milestone: byM, rows: o };
    },
    crm_report_conversion: p => {
      const day = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
      const ownerId = p.p_owner ? (DB.crm_team.find(t => t.display_name === p.p_owner) || {}).user_id : null;
      const cohort = DB.crm_attempts.filter(a => (!ownerId || a.owner_id === ownerId || a.exit_owner_id === ownerId) && DB.crm_attempt_milestones.some(m => m.attempt_id === a.id && m.milestone === 'app_received' && day(m.at) >= p.p_from && day(m.at) <= p.p_to));
      const has = (a, ms) => DB.crm_attempt_milestones.some(m => m.attempt_id === a.id && m.milestone === ms);
      const rows = ORDER.map((ms, i) => {
        const ent = cohort.filter(a => has(a, ms)), prog = ent.filter(a => ORDER.slice(i + 1).some(x => has(a, x))), ex = ent.filter(a => a.exit_milestone === ms);
        const wait = ent.filter(a => !prog.includes(a) && !ex.includes(a));
        return { key: ms, entered: ent.length, progressed: prog.length, exited: ex.length, waiting: wait.length, ids: { entered: ent.map(a => a.id), progressed: prog.map(a => a.id), exited: ex.map(a => a.id), waiting: wait.map(a => a.id) } };
      });
      return { cohort: cohort.length, rows };
    },
    crm_report_sources: p => {
      const day = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
      const apps = DB.crm_applications.filter(a => day(a.received_at) >= p.p_from && day(a.received_at) <= p.p_to && (!p.p_intake || a.intake === p.p_intake));
      const atts = ap => DB.crm_attempts.filter(a => a.application_id === ap.id);
      const has = (a, ms) => DB.crm_attempt_milestones.some(m => m.attempt_id === a.id && m.milestone === ms);
      const by = {};
      apps.forEach(ap => {
        const r = by[ap.source] = by[ap.source] || { key: ap.source, applications: 0, first_conv: 0, wants: 0, qualified: 0, orientation: 0, in_progress: 0, ids: { applications: [], first_conv: [], wants: [], qualified: [], orientation: [], in_progress: [] } };
        const add = k => { r[k]++; r.ids[k].push(ap.id); };
        add('applications');
        if (atts(ap).some(a => has(a, 'first_conv'))) add('first_conv');
        if (atts(ap).some(a => a.wants_at)) add('wants');
        if (atts(ap).some(a => a.qualified_at)) add('qualified');
        if (atts(ap).some(a => has(a, 'orientation'))) add('orientation');
        if (atts(ap).some(a => a.status === 'open' && a.milestone !== 'orientation')) add('in_progress');
      });
      return { total: apps.length, rows: Object.values(by).sort((a, b) => b.applications - a.applications) };
    },
    crm_correct_phone: p => { const d = DB.crm_drivers.find(x => x.id === p.p_driver); d.phone = '+1' + String(p.p_phone).replace(/\D/g, '').slice(-10); d.phone_bad = false; return { msg: 'Number corrected.' }; },
  };
  const client = {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: ME.id, email: ME.email } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }), signInWithPassword: async () => ({ error: null }), getUser: async () => ({ data: { user: { id: ME.id, email: ME.email } } }),
    },
    from: t => builder(t),
    rpc: async (name, args) => {
      await new Promise(r => setTimeout(r, 15));
      if (!RPC[name]) return { data: [], error: null };
      if (name !== 'crm_whoami' && !canRead()) return err('not authorized');
      try { const d = RPC[name](args || {}); save(); return { data: d, error: null }; } catch (e) { return err(e.message); }
    },
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: { message: 'fake' } }), upload: async () => ({ error: { message: 'fake' } }) }) },
  };
  window.supabase = { createClient: () => client };
})();
