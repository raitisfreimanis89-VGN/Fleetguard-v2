-- 025_crm_phase3.sql: VGN recruiting CRM, Phase 3. ADDITIVE.
--   * every remaining milestone (MVR decision + internal qualification, Clearinghouse,
--     drug test with a 48 h result check that starts at COMPLETION, orientation)
--   * logged handoffs between Carl and Ray
--   * ending an attempt: stage, reason, who decided, who recorded. Recoverable
--     reasons go inactive (return after 30 days), VGN decisions close for good
--   * the free-lead queue: day 30 or an earlier reply; one atomic claim opens the
--     next attempt; replayed replies are harmless (crm_replies.reply_id is unique)
-- New columns are nullable / defaulted, so the Phase 2 screens keep working.

alter table public.crm_settings add column if not exists test_result_hours int not null default 48 check (test_result_hours between 1 and 240);
alter table public.crm_settings add column if not exists return_days int not null default 30 check (return_days between 1 and 365);
alter table public.crm_attempts add column if not exists test_scheduled_at timestamptz;
alter table public.crm_attempts add column if not exists claimed_at timestamptz;
alter table public.crm_attempts add constraint crm_attempts_exit_reason_chk check (exit_reason is null or exit_reason in
  ('changed_mind','stopped_responding','other_offer','lease_later','not_qualify','mvr_declined'));
alter table public.crm_attempts add constraint crm_attempts_decided_by_chk check (exit_decided_by is null or exit_decided_by in ('Driver','VGN','Unknown'));

create table public.crm_replies (
  reply_id    text primary key,                       -- provider id later; 'manual:<uuid>' when a recruiter records it
  attempt_id  uuid not null references public.crm_attempts(id) on delete cascade,
  at          timestamptz not null default now(),
  body        text,
  recorded_by text not null
);
alter table public.crm_replies enable row level security;
create policy crm_replies_read on public.crm_replies for select to authenticated using (public.crm_can_read());
revoke all on public.crm_replies from anon;

-- ── helpers ──────────────────────────────────────────────────────────────────
create function public.crm_reason_label(p text) returns text language sql immutable as $$
  select case p
    when 'changed_mind' then 'Changed mind' when 'stopped_responding' then 'Stopped responding'
    when 'other_offer' then 'Accepted another offer' when 'lease_later' then 'Lease later'
    when 'not_qualify' then 'Does not qualify' when 'mvr_declined' then 'MVR declined' else p end
$$;
create function public.crm_reason_closes(p text) returns boolean language sql immutable as $$
  select p in ('not_qualify', 'mvr_declined')
$$;
create function public.crm_fmt(p timestamptz) returns text language sql stable set search_path = public as $$
  select to_char(p at time zone public.crm_tz(), 'Mon FMDD, FMHH12:MI AM')
$$;

-- 48 h (setting) after the test was COMPLETED. Scheduling alone never starts it.
create function public.crm_add_test_task(p_att uuid) returns void
language sql security definer set search_path = public as $$
  insert into public.crm_tasks (attempt_id, driver_id, owner_id, kind, label, due_at, milestone, obligation_key)
  select a.id, a.driver_id, a.owner_id, 'test_result', 'Check drug-test result with provider',
         a.test_done_at + make_interval(hours => s.test_result_hours), 'dt_completed',
         'test:' || a.id || ':' || floor(extract(epoch from a.test_done_at))::bigint
  from public.crm_attempts a, public.crm_settings s
  where a.id = p_att and s.id = 1 and a.status = 'open' and a.milestone = 'dt_completed' and a.test_done_at is not null
  on conflict (obligation_key) do nothing
$$;

create function public.crm_end_internal(p_att uuid, p_reason text, p_decided_by text, p_note text, p_actor text) returns text
language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_close boolean := public.crm_reason_closes(p_reason); v_days int;
begin
  select * into a from public.crm_attempts where id = p_att for update;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  select return_days into v_days from public.crm_settings where id = 1;
  update public.crm_attempts set
    status = case when v_close then 'closed' else 'inactive' end,
    exit_milestone = a.milestone, exit_at = now(), exit_reason = p_reason,
    exit_decided_by = case when v_close then 'VGN' else p_decided_by end,
    exit_recorded_by = p_actor, exit_owner_id = a.owner_id,
    return_at = case when v_close then null else now() + make_interval(days => v_days) end
  where id = p_att;
  update public.crm_tasks set status = 'cancelled', done_at = now(), done_by = p_actor, how = 'Attempt ended'
   where attempt_id = p_att and status = 'open';
  perform public.crm_log(p_att, 'exit', 'Attempt ended at "' || public.crm_ms_label(a.milestone) || '" · '
    || public.crm_reason_label(p_reason) || ' · decided by ' || case when v_close then 'VGN' else p_decided_by end
    || coalesce(' · ' || nullif(trim(coalesce(p_note, '')), ''), ''), p_actor);
  return case when v_close
    then 'Closed by VGN (' || public.crm_reason_label(p_reason) || '). Excluded from outreach and automatic return.'
    else 'Ended as "' || public.crm_reason_label(p_reason) || '". Back in the free queue on '
         || to_char((now() + make_interval(days => v_days)) at time zone public.crm_tz(), 'Mon FMDD') || ' (day ' || v_days || '), or sooner if the driver gets back in touch.' end;
end $$;

-- ── client actions ───────────────────────────────────────────────────────────
-- Screening steps after the documents. One step at a time (crm_set_milestone
-- refuses jumps); approvals need an explicit confirmation.
create function public.crm_advance(p_attempt uuid, p_to text, p_confirmed boolean default false,
  p_when timestamptz default null, p_years int default null, p_otr text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; d public.crm_drivers; v_actor text; msg text;
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  select * into a from public.crm_attempts where id = p_attempt for update;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  if p_to not in ('mvr_approved','ch_pending','ch_cleared','dt_scheduled','dt_completed','dt_cleared','orientation') then
    raise exception 'Use the matching button for this step.' using errcode = 'P0001';
  end if;
  if p_to in ('mvr_approved','ch_cleared','dt_cleared') and not coalesce(p_confirmed, false) then
    raise exception 'This step needs an explicit confirmation.' using errcode = 'P0001';
  end if;
  if p_to in ('dt_scheduled','dt_completed','orientation') and p_when is null then
    raise exception 'Pick the date and time.' using errcode = 'P0001';
  end if;
  if p_to = 'dt_completed' and p_when > now() + interval '5 minutes' then
    raise exception 'The completion time cannot be in the future.' using errcode = 'P0001';
  end if;
  if p_to in ('dt_scheduled','orientation') and p_when < now() - interval '12 hours' then
    raise exception 'That date is in the past.' using errcode = 'P0001';
  end if;
  if p_otr is not null and p_otr not in ('yes','no','unsure') then raise exception 'Bad OTR value.' using errcode = '22023'; end if;

  if p_to = 'mvr_approved' then
    update public.crm_drivers set years_experience = coalesce(p_years, years_experience), otr_interest = coalesce(p_otr, otr_interest)
     where id = a.driver_id returning * into d;
    perform public.crm_set_milestone(a.id, 'mvr_approved', 'VGN approved the MVR');
    if d.years_experience >= 2 and d.otr_interest = 'yes' then
      update public.crm_attempts set qualified_at = now(), qualified_by = v_actor where id = a.id;
      perform public.crm_log(a.id, 'qualified', 'VGN internally qualified (2+ years, OTR lease interest, MVR approved) — internal only', v_actor);
      msg := 'MVR approved. The driver is internally qualified.';
    else
      perform public.crm_log(a.id, 'note', 'Not marked qualified yet: needs 2+ years of driving and OTR lease interest on file', 'System');
      msg := 'MVR approved. Not marked qualified yet: experience or OTR interest missing.';
    end if;
  elsif p_to = 'dt_scheduled' then
    perform public.crm_set_milestone(a.id, 'dt_scheduled', 'test on ' || public.crm_fmt(p_when));
    update public.crm_attempts set test_scheduled_at = p_when where id = a.id;
    msg := 'Drug test scheduled. The result reminder starts only when the test is completed.';
  elsif p_to = 'dt_completed' then
    update public.crm_attempts set test_done_at = p_when where id = a.id;
    perform public.crm_set_milestone(a.id, 'dt_completed', 'completed ' || public.crm_fmt(p_when));
    perform public.crm_add_test_task(a.id);
    msg := 'Test completed. If there is no result after ' || (select test_result_hours from public.crm_settings where id = 1) || ' hours, the owner is reminded to check the provider.';
  elsif p_to = 'orientation' then
    update public.crm_attempts set appt_at = p_when where id = a.id;
    perform public.crm_set_milestone(a.id, 'orientation', public.crm_fmt(p_when));
    msg := 'Orientation scheduled at the yard for ' || public.crm_fmt(p_when) || '. This is the final milestone.';
  else
    perform public.crm_set_milestone(a.id, p_to);
    msg := public.crm_ms_label(p_to) || ' recorded.';
  end if;
  return jsonb_build_object('msg', msg);
end $$;

create function public.crm_mvr_decision(p_attempt uuid, p_approved boolean, p_confirmed boolean,
  p_years int default null, p_otr text default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts;
begin
  perform public.crm_require();
  if not coalesce(p_confirmed, false) then raise exception 'Confirm that VGN reviewed the MVR.' using errcode = 'P0001'; end if;
  select * into a from public.crm_attempts where id = p_attempt;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  if a.milestone <> 'mvr_review' then raise exception 'The MVR decision comes after the documents are received.' using errcode = 'P0001'; end if;
  if p_approved then return public.crm_advance(p_attempt, 'mvr_approved', true, null, p_years, p_otr); end if;
  return jsonb_build_object('msg', public.crm_end_internal(p_attempt, 'mvr_declined', 'VGN', p_note, public.crm_actor_name()));
end $$;

create function public.crm_end_attempt(p_attempt uuid, p_reason text, p_decided_by text default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.crm_require();
  if p_reason is null or p_reason not in ('changed_mind','stopped_responding','other_offer','lease_later','not_qualify','mvr_declined') then
    raise exception 'Pick a reason.' using errcode = '22023';
  end if;
  if not public.crm_reason_closes(p_reason) and coalesce(p_decided_by, '') not in ('Driver','VGN','Unknown') then
    raise exception 'Pick who decided.' using errcode = '22023';
  end if;
  return jsonb_build_object('msg', public.crm_end_internal(p_attempt, p_reason, p_decided_by, p_note, public.crm_actor_name()));
end $$;

create function public.crm_transfer(p_attempt uuid, p_to_name text, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_to uuid; v_from text; v_actor text;
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  select * into a from public.crm_attempts where id = p_attempt for update;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  select user_id into v_to from public.crm_team where display_name = p_to_name and active;
  if v_to is null then raise exception 'Unknown recruiter "%".', p_to_name using errcode = '22023'; end if;
  if v_to = a.owner_id then raise exception '% already owns this driver.', p_to_name using errcode = 'P0001'; end if;
  select display_name into v_from from public.crm_team where user_id = a.owner_id;
  update public.crm_attempts set owner_id = v_to where id = a.id;
  update public.crm_tasks set owner_id = v_to where attempt_id = a.id and status = 'open';
  perform public.crm_log(a.id, 'transfer', 'Transferred from ' || coalesce(v_from, 'unassigned') || ' to ' || p_to_name
    || coalesce(' · ' || nullif(trim(coalesce(p_note, '')), ''), ''), v_actor);
  return jsonb_build_object('msg', 'Now owned by ' || p_to_name || '. Open follow-ups and promised callbacks moved too; due times are unchanged.');
end $$;

-- A driver whose attempt ended gets back in touch. Frees the lead at once.
-- The reply id makes a replayed notification harmless.
create function public.crm_record_reply(p_attempt uuid, p_text text default null, p_reply_id text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_actor text; v_id text := coalesce(nullif(trim(coalesce(p_reply_id, '')), ''), 'manual:' || gen_random_uuid());
        v_body text := nullif(left(trim(coalesce(p_text, '')), 300), '');
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  insert into public.crm_replies (reply_id, attempt_id, body, recorded_by) values (v_id, p_attempt, v_body, v_actor)
    on conflict (reply_id) do nothing;
  if not found then return jsonb_build_object('msg', 'Already recorded — replay ignored.', 'replay', true); end if;
  select * into a from public.crm_attempts where id = p_attempt for update;
  perform public.crm_log(a.id, 'reply', 'Driver got back in touch' || coalesce(': “' || v_body || '”', ''), v_actor);
  if a.status <> 'inactive' then return jsonb_build_object('msg', 'Saved on the profile. ' || case when a.status = 'closed' then 'Closed by VGN: not released.' else 'The attempt is still open.' end); end if;
  if a.claimed_by is not null then return jsonb_build_object('msg', 'Saved. ' || a.claimed_by || ' already claimed this driver.'); end if;
  if not a.is_free then
    update public.crm_attempts set is_free = true, free_at = now(), free_why = 'Got back in touch' where id = a.id;
    perform public.crm_log(a.id, 'free', 'Released to the free-lead queue (driver got back in touch)', 'System');
  end if;
  return jsonb_build_object('msg', 'Saved. The driver is in the free queue now: Carl or Ray can claim.');
end $$;

-- First successful claim wins: one conditional UPDATE, so two people clicking at
-- the same moment cannot both win. Exactly one new attempt opens.
create function public.crm_claim(p_attempt uuid, p_owner_name text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_owner uuid; v_name text; v_actor text; v_new uuid; v_n int; v_prev_owner text;
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  if p_owner_name is not null then
    select user_id, display_name into v_owner, v_name from public.crm_team where display_name = p_owner_name and active;
  else
    select user_id, display_name into v_owner, v_name from public.crm_team where user_id = auth.uid() and active;
  end if;
  if v_owner is null then raise exception 'Pick which recruiter takes this driver.' using errcode = 'P0001'; end if;
  update public.crm_attempts set claimed_by = v_name, claimed_at = now(), is_free = false
   where id = p_attempt and status = 'inactive' and is_free and claimed_by is null
   returning * into a;
  if not found then
    select * into a from public.crm_attempts where id = p_attempt;
    if a.claimed_by is not null then raise exception 'Already claimed by %.', a.claimed_by using errcode = 'P0001'; end if;
    raise exception 'This driver is not in the free queue.' using errcode = 'P0001';
  end if;
  select coalesce(max(n), 0) + 1 into v_n from public.crm_attempts where application_id = a.application_id;
  insert into public.crm_attempts (application_id, driver_id, n, owner_id, milestone, milestone_at, is_test)
    values (a.application_id, a.driver_id, v_n, v_owner, 'app_received', now(), a.is_test) returning id into v_new;
  insert into public.crm_attempt_milestones (attempt_id, milestone, by_name) values (v_new, 'app_received', v_actor);
  select display_name into v_prev_owner from public.crm_team where user_id = a.exit_owner_id;
  perform public.crm_log(v_new, 'claim', 'Claimed by ' || v_name || ' — attempt #' || v_n || '. Previous: '
    || public.crm_reason_label(a.exit_reason) || ' at "' || public.crm_ms_label(a.exit_milestone) || '" on '
    || to_char(a.exit_at at time zone public.crm_tz(), 'Mon FMDD') || ', owner ' || coalesce(v_prev_owner, '—'), v_actor);
  perform public.crm_log(a.id, 'claim', 'Claimed by ' || v_name || ' — new attempt #' || v_n || ' opened', v_actor);
  return jsonb_build_object('msg', v_name || ' owns attempt #' || v_n || '. The original source and the earlier history stay on the profile.', 'attempt_id', v_new);
end $$;

-- ── scheduled job: + test-result checks + day-30 return (runs every 5 min) ──
create or replace function public.crm_run_jobs() returns jsonb
language plpgsql security definer set search_path = public as $$
declare a record; n_docs int; n_test int; n_free int := 0; b_docs int; b_test int;
begin
  select count(*) filter (where kind = 'docs'), count(*) filter (where kind = 'test_result') into b_docs, b_test from public.crm_tasks;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'docs_requested' loop perform public.crm_add_docs_task(a.id); end loop;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'dt_completed' and test_done_at is not null loop perform public.crm_add_test_task(a.id); end loop;
  select count(*) filter (where kind = 'docs') - b_docs, count(*) filter (where kind = 'test_result') - b_test into n_docs, n_test from public.crm_tasks;
  -- Day 30: an inactive, unclaimed, not-yet-released driver enters the free queue ONCE.
  for a in
    update public.crm_attempts set is_free = true, free_at = return_at, free_why = 'Day ' || (select return_days from public.crm_settings where id = 1) || ' — no reply'
     where status = 'inactive' and not is_free and claimed_by is null and free_at is null and return_at is not null and return_at <= now()
     returning id
  loop
    perform public.crm_log(a.id, 'free', 'Released to the free-lead queue (day 30)', 'System');
    n_free := n_free + 1;
  end loop;
  return jsonb_build_object('docs_tasks_created', n_docs, 'test_tasks_created', n_test, 'released_day30', n_free,
                            'swept_leads', public.crm_intake_sweep(), 'at', now());
end $$;

-- ── permissions (new public functions are anon-executable by default) ─────
do $$
declare f text;
begin
  foreach f in array array['crm_reason_label(text)', 'crm_reason_closes(text)', 'crm_fmt(timestamptz)',
    'crm_add_test_task(uuid)', 'crm_end_internal(uuid,text,text,text,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['crm_advance(uuid,text,boolean,timestamptz,int,text)',
    'crm_mvr_decision(uuid,boolean,boolean,int,text,text)', 'crm_end_attempt(uuid,text,text,text)',
    'crm_transfer(uuid,text,text)', 'crm_record_reply(uuid,text,text)', 'crm_claim(uuid,text)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
revoke all on function public.crm_run_jobs() from public, anon, authenticated;
