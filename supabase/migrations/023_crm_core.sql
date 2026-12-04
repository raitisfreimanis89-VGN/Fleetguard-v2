-- 023_crm_core.sql: VGN recruiting CRM, Phase 2 core.
--
-- ADDITIVE ONLY. New crm_* tables and functions, plus on the existing driver_leads table:
--   * one nullable column (submission_key) with a partial unique index, and
--   * one AFTER INSERT trigger that can never fail the lead insert (it catches
--     its own errors and records them in crm_intake_errors).
-- Intake starts in 'test_only' mode: only leads flagged test=true flow into the
-- CRM, so real website leads are untouched until go-live sets intake_mode='all'.
--
-- Every business rule lives in a SECURITY DEFINER function, so the board, the
-- profile and the scheduled job cannot disagree. Clients read crm_* tables
-- through RLS (crm_can_read) and never write them directly.

-- ── 1. Settings (single row) ─────────────────────────────────────────────────
create table public.crm_settings (
  id                smallint primary key default 1 check (id = 1),
  intake_mode       text not null default 'off' check (intake_mode in ('off','test_only','all')),
  intake_since      timestamptz,
  test_mode         boolean not null default true,   -- new manual records are flagged test while on
  assign_mode       text not null default 'pref_ray' check (assign_mode in ('pref_ray','pref_rr','claim')),
  rr_next           text not null default 'Carl' check (rr_next in ('Carl','Ray')),
  timezone          text not null default 'America/Chicago',
  doc_reminder_hour int  not null default 9 check (doc_reminder_hour between 0 and 23),
  test_fail_intake  boolean not null default false,  -- test switch: simulate a CRM write failure
  updated_at        timestamptz not null default now()
);
insert into public.crm_settings (id, intake_mode, intake_since) values (1, 'test_only', now());

-- ── 2. Team allow-list (admins manage it; users cannot add themselves) ──────
create table public.crm_team (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  display_name text not null unique check (length(display_name) between 1 and 40),
  active       boolean not null default true,
  added_at     timestamptz not null default now(),
  added_by     uuid
);

-- ── 3. Records ───────────────────────────────────────────────────────────────
create sequence public.crm_app_seq start 1001;

create table public.crm_drivers (
  id               uuid primary key default gen_random_uuid(),
  full_name        text not null check (length(full_name) between 1 and 120),
  phone            text not null,                                -- E.164
  state            text,
  years_experience int check (years_experience between 0 and 70),
  otr_interest     text check (otr_interest in ('yes','no','unsure')),
  phone_bad        boolean not null default false,
  sms_consent      boolean not null default false,
  sms_opt_out      boolean not null default false,
  email_opt_out    boolean not null default false,
  review_with      uuid references public.crm_drivers(id) on delete set null,  -- same phone as another driver
  is_test          boolean not null default false,
  created_at       timestamptz not null default now()
);
create index crm_drivers_phone_idx on public.crm_drivers (phone);

create table public.crm_applications (
  id            uuid primary key default gen_random_uuid(),
  ref           text not null unique default ('APP-' || nextval('public.crm_app_seq')),
  driver_id     uuid not null references public.crm_drivers(id) on delete cascade,
  lead_id       uuid unique references public.driver_leads(id) on delete set null,   -- one application per lead
  source        text not null check (source in ('Indeed','Meta','Craigslist','Referral','Direct','Phone call','Other')),
  source_raw    text,
  intake        text not null check (intake in ('form','manual')),
  meta_lead_id  text,
  meta_click_id boolean not null default false,
  share_status  text not null default 'unknown' check (share_status in ('allowed','unknown','no')),
  preference    text,
  program       text,
  received_at   timestamptz not null default now(),
  created_by    uuid,
  is_test       boolean not null default false
);
create index crm_applications_driver_idx on public.crm_applications (driver_id);

create table public.crm_attempts (
  id               uuid primary key default gen_random_uuid(),
  application_id   uuid not null references public.crm_applications(id) on delete cascade,
  driver_id        uuid not null references public.crm_drivers(id) on delete cascade,
  n                int  not null default 1,
  owner_id         uuid references public.crm_team(user_id) on delete set null,
  milestone        text not null default 'app_received' check (milestone in (
                     'app_received','first_conv','docs_requested','mvr_review','mvr_approved',
                     'ch_pending','ch_cleared','dt_scheduled','dt_completed','dt_cleared','orientation')),
  milestone_at     timestamptz not null default now(),
  status           text not null default 'open' check (status in ('open','inactive','closed')),
  wants_at         timestamptz, wants_by text,          -- "Driver wants to proceed" (pre-screen)
  qualified_at     timestamptz, qualified_by text,      -- internal VGN qualification, never shared
  appt_at          timestamptz,
  test_done_at     timestamptz,
  exit_milestone   text, exit_at timestamptz, exit_reason text,
  exit_decided_by  text, exit_recorded_by text, exit_owner_id uuid,
  return_at        timestamptz,
  is_free          boolean not null default false, free_at timestamptz, free_why text, claimed_by text,
  is_test          boolean not null default false,
  created_at       timestamptz not null default now(),
  unique (application_id, n)
);
create unique index crm_one_open_attempt_per_driver on public.crm_attempts (driver_id) where status = 'open';

create table public.crm_attempt_milestones (
  id         bigint generated always as identity primary key,
  attempt_id uuid not null references public.crm_attempts(id) on delete cascade,
  milestone  text not null,
  at         timestamptz not null default now(),
  by_name    text not null
);
create index crm_attempt_milestones_att_idx on public.crm_attempt_milestones (attempt_id);

create table public.crm_activities (
  id         bigint generated always as identity primary key,
  attempt_id uuid not null references public.crm_attempts(id) on delete cascade,
  driver_id  uuid not null references public.crm_drivers(id) on delete cascade,
  at         timestamptz not null default now(),
  actor_id   uuid,
  actor_name text not null,
  kind       text not null,
  body       text not null,
  data       jsonb
);
create index crm_activities_driver_idx on public.crm_activities (driver_id, at desc);

create table public.crm_tasks (
  id             uuid primary key default gen_random_uuid(),
  attempt_id     uuid not null references public.crm_attempts(id) on delete cascade,
  driver_id      uuid not null references public.crm_drivers(id) on delete cascade,
  owner_id       uuid references public.crm_team(user_id) on delete set null,
  kind           text not null check (kind in ('callback','docs','test_result')),
  label          text not null,
  due_at         timestamptz not null,
  milestone      text,                 -- obligation belongs to this milestone (null for callbacks)
  obligation_key text unique,          -- one reminder per obligation, however often the job runs
  status         text not null default 'open' check (status in ('open','done','cancelled')),
  created_at     timestamptz not null default now(),
  done_at        timestamptz, done_by text, how text
);
create index crm_tasks_open_idx on public.crm_tasks (status, due_at);

create table public.crm_intake_errors (
  id          bigint generated always as identity primary key,
  lead_id     uuid,
  at          timestamptz not null default now(),
  error       text not null,
  resolved_at timestamptz
);

-- The public form's idempotency key. Nullable: old rows and old cached pages have none.
alter table public.driver_leads add column if not exists submission_key uuid;
create unique index if not exists driver_leads_submission_key_uq
  on public.driver_leads (submission_key) where submission_key is not null;

-- ── 4. Small helpers ─────────────────────────────────────────────────────────
create function public.crm_tz() returns text
language sql stable set search_path = public as $$ select timezone from public.crm_settings where id = 1 $$;

-- Next day at HH:00 in the workspace timezone (DST-safe).
create function public.crm_next_day_at(p_ts timestamptz, p_hour int) returns timestamptz
language sql stable set search_path = public as $$
  select ((date_trunc('day', p_ts at time zone public.crm_tz()) + interval '1 day' + make_interval(hours => p_hour))
          at time zone public.crm_tz())
$$;

create function public.crm_norm_phone(p text) returns text
language sql immutable as $$
  select case when d ~ '^\d{10}$' then '+1' || d when d ~ '^1\d{10}$' then '+' || d else null end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as d) x
$$;

-- driver_leads.source is already classified by the landing page.
create function public.crm_map_source(p_source text) returns text
language sql immutable as $$
  select case lower(coalesce(p_source, ''))
    when 'indeed' then 'Indeed' when 'facebook' then 'Meta' when 'instagram' then 'Meta'
    when 'craigslist' then 'Craigslist' when 'referral' then 'Referral'
    when 'direct' then 'Direct' when 'vgn-jobs' then 'Direct' when '' then 'Direct'
    else 'Other' end
$$;

create function public.crm_ms_label(p text) returns text
language sql immutable as $$
  select case p
    when 'app_received'   then 'Application received'
    when 'first_conv'     then 'First conversation'
    when 'docs_requested' then 'Documents requested'
    when 'mvr_review'     then 'Documents received · MVR under review'
    when 'mvr_approved'   then 'MVR approved'
    when 'ch_pending'     then 'Clearinghouse pending'
    when 'ch_cleared'     then 'Clearinghouse cleared'
    when 'dt_scheduled'   then 'Drug test scheduled'
    when 'dt_completed'   then 'Drug test completed · awaiting result'
    when 'dt_cleared'     then 'Drug test cleared'
    when 'orientation'    then 'Orientation scheduled at the yard'
    else p end
$$;

-- ── 5. Access ────────────────────────────────────────────────────────────────
-- Admin, or an active crm_team member; never a banned account.
create function public.crm_can_read() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.banned_at is null
           and (p.role = 'admin' or exists (select 1 from public.crm_team t where t.user_id = p.id and t.active))
    from public.profiles p where p.id = auth.uid()), false)
$$;

create function public.crm_require() returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.crm_can_read() then raise exception 'not authorized' using errcode = '42501'; end if;
end $$;

create function public.crm_actor_name() returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select display_name from public.crm_team where user_id = auth.uid() and active),
    case when public.is_admin() then 'Admin' end,
    'System')
$$;

create function public.crm_whoami() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'can_read', public.crm_can_read(),
    'is_admin', public.is_admin(),
    'name',     (select display_name from public.crm_team where user_id = auth.uid() and active),
    'member',   exists (select 1 from public.crm_team where user_id = auth.uid() and active))
$$;

-- ── 6. Core rules (internal) ─────────────────────────────────────────────────
create function public.crm_log(p_att uuid, p_kind text, p_body text, p_actor text default null, p_data jsonb default null)
returns void language sql security definer set search_path = public as $$
  insert into public.crm_activities (attempt_id, driver_id, actor_id, actor_name, kind, body, data)
  select a.id, a.driver_id, auth.uid(), coalesce(p_actor, public.crm_actor_name()), p_kind, p_body, p_data
  from public.crm_attempts a where a.id = p_att
$$;

create function public.crm_pick_owner(p_pref text) returns uuid
language plpgsql security definer set search_path = public as $$
declare s public.crm_settings; who text;
begin
  select * into s from public.crm_settings where id = 1 for update;
  if s.assign_mode = 'claim' then return null; end if;
  if p_pref in ('Ray', 'Carl') then who := p_pref;
  elsif s.assign_mode = 'pref_ray' then who := 'Ray';
  else
    who := s.rr_next;
    update public.crm_settings set rr_next = case when s.rr_next = 'Carl' then 'Ray' else 'Carl' end where id = 1;
  end if;
  return (select user_id from public.crm_team where display_name = who and active);
end $$;

create function public.crm_create_application(
  p_name text, p_phone text, p_source text, p_source_raw text, p_intake text, p_owner uuid,
  p_lead uuid, p_pref text, p_program text, p_meta_lead_id text, p_share text,
  p_sms_consent boolean, p_is_test boolean, p_received timestamptz, p_actor text, p_note text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_phone text := public.crm_norm_phone(p_phone);
  v_at    timestamptz := coalesce(p_received, now());
  v_match public.crm_drivers;
  v_drv uuid; v_app uuid; v_att uuid; v_owner text;
begin
  if v_phone is null then raise exception 'Enter a 10-digit US phone number.' using errcode = '22023'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'Enter the driver''s name.' using errcode = '22023'; end if;
  -- Never merge people on a shared phone number: create the driver and flag it.
  select * into v_match from public.crm_drivers where phone = v_phone order by created_at limit 1;
  insert into public.crm_drivers (full_name, phone, sms_consent, review_with, is_test)
    values (left(trim(p_name), 120), v_phone, coalesce(p_sms_consent, false), v_match.id, coalesce(p_is_test, false))
    returning id into v_drv;
  insert into public.crm_applications (driver_id, lead_id, source, source_raw, intake, meta_lead_id, share_status,
                                       preference, program, received_at, created_by, is_test)
    values (v_drv, p_lead, p_source, p_source_raw, p_intake, nullif(trim(coalesce(p_meta_lead_id, '')), ''),
            coalesce(p_share, 'unknown'), p_pref, p_program, v_at, auth.uid(), coalesce(p_is_test, false))
    returning id into v_app;
  insert into public.crm_attempts (application_id, driver_id, n, owner_id, milestone, milestone_at, is_test)
    values (v_app, v_drv, 1, p_owner, 'app_received', v_at, coalesce(p_is_test, false))
    returning id into v_att;
  insert into public.crm_attempt_milestones (attempt_id, milestone, at, by_name) values (v_att, 'app_received', v_at, p_actor);
  select display_name into v_owner from public.crm_team where user_id = p_owner;
  perform public.crm_log(v_att, 'intake',
    case when p_intake = 'form' then 'Application received from the FleetGuards form' else 'Lead entered manually' end
    || ' · source ' || p_source || coalesce(' · ' || nullif(trim(coalesce(p_note, '')), ''), ''), p_actor);
  perform public.crm_log(v_att, 'owner', coalesce('Owner set to ' || v_owner, 'No owner yet — first to claim'), 'System');
  if v_match.id is not null then
    perform public.crm_log(v_att, 'flag', 'Same phone as ' || v_match.full_name || ' — flagged for review, not merged', 'System');
  end if;
  return v_att;
end $$;

-- One step at a time, in order. Obligations of the old milestone resolve.
create function public.crm_set_milestone(p_att uuid, p_to text, p_extra text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  a public.crm_attempts;
  v_actor text := public.crm_actor_name();
  v_order text[] := array['app_received','first_conv','docs_requested','mvr_review','mvr_approved',
                          'ch_pending','ch_cleared','dt_scheduled','dt_completed','dt_cleared','orientation'];
begin
  select * into a from public.crm_attempts where id = p_att for update;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  if array_position(v_order, p_to) is distinct from array_position(v_order, a.milestone) + 1 then
    raise exception 'Cannot move from "%" to "%". Record each step in order.',
      public.crm_ms_label(a.milestone), public.crm_ms_label(p_to) using errcode = 'P0001';
  end if;
  update public.crm_attempts set milestone = p_to, milestone_at = now() where id = p_att;
  insert into public.crm_attempt_milestones (attempt_id, milestone, by_name) values (p_att, p_to, v_actor);
  update public.crm_tasks set status = 'done', done_at = now(), done_by = v_actor, how = 'Resolved: ' || public.crm_ms_label(p_to)
    where attempt_id = p_att and status = 'open' and milestone is not null and milestone <> p_to;
  perform public.crm_log(p_att, 'milestone', public.crm_ms_label(p_to) || coalesce(' · ' || p_extra, ''), v_actor,
                         jsonb_build_object('from', a.milestone, 'to', p_to));
end $$;

create function public.crm_add_docs_task(p_att uuid) returns void
language sql security definer set search_path = public as $$
  insert into public.crm_tasks (attempt_id, driver_id, owner_id, kind, label, due_at, milestone, obligation_key)
  select a.id, a.driver_id, a.owner_id, 'docs', 'Follow up on documents',
         public.crm_next_day_at(a.milestone_at, s.doc_reminder_hour), 'docs_requested',
         'docs:' || a.id || ':' || floor(extract(epoch from a.milestone_at))::bigint
  from public.crm_attempts a, public.crm_settings s
  where a.id = p_att and s.id = 1 and a.status = 'open' and a.milestone = 'docs_requested'
  on conflict (obligation_key) do nothing
$$;

create function public.crm_wants_internal(p_att uuid, p_actor text) returns boolean
language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts;
begin
  select * into a from public.crm_attempts where id = p_att for update;
  if a.wants_at is not null then return false; end if;
  if a.milestone not in ('app_received', 'first_conv') then
    raise exception '"Driver wants to proceed" is recorded before screening starts.' using errcode = 'P0001';
  end if;
  update public.crm_attempts set wants_at = now(), wants_by = p_actor where id = p_att;
  perform public.crm_log(p_att, 'wants', 'Driver wants to proceed (pre-screen conversation outcome)', p_actor);
  return true;
end $$;

create function public.crm_add_callback(p_att uuid, p_when timestamptz, p_note text, p_actor text) returns void
language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts;
begin
  if p_when is null then raise exception 'Pick the date and time you promised.' using errcode = 'P0001'; end if;
  if p_when < now() - interval '5 minutes' then raise exception 'That callback time is in the past.' using errcode = 'P0001'; end if;
  select * into a from public.crm_attempts where id = p_att;
  insert into public.crm_tasks (attempt_id, driver_id, owner_id, kind, label, due_at)
    values (a.id, a.driver_id, a.owner_id, 'callback', 'Call back (promised)', p_when);
  perform public.crm_log(p_att, 'call',
    'Call back promised for ' || to_char(p_when at time zone public.crm_tz(), 'Mon FMDD, FMHH12:MI AM')
    || coalesce(' · ' || nullif(trim(coalesce(p_note, '')), ''), ''), p_actor);
end $$;

-- ── 7. Website intake bridge (never blocks the lead) ─────────────────────────
create function public.crm_intake_from_lead(p_lead uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare l public.driver_leads; s public.crm_settings;
begin
  select * into s from public.crm_settings where id = 1;
  if s.test_fail_intake then raise exception 'simulated CRM write failure (test switch on)'; end if;
  if exists (select 1 from public.crm_applications where lead_id = p_lead) then return null; end if;
  select * into l from public.driver_leads where id = p_lead;
  if not found then return null; end if;
  return public.crm_create_application(
    l.full_name, l.phone, public.crm_map_source(l.source), nullif(concat_ws(' / ', l.source, l.utm_source), ''),
    'form', public.crm_pick_owner(l.recruiter), l.id, l.recruiter, l.program, null, 'unknown',
    coalesce(l.consent, false), coalesce(l.test, false), l.created_at, 'System', null);
end $$;

create function public.crm_on_lead_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare s public.crm_settings;
begin
  select * into s from public.crm_settings where id = 1;
  if s.intake_mode = 'off' or (s.intake_mode = 'test_only' and not coalesce(new.test, false)) then return new; end if;
  begin
    perform public.crm_intake_from_lead(new.id);
  exception when others then
    begin
      insert into public.crm_intake_errors (lead_id, error) values (new.id, sqlerrm);
    exception when others then null;   -- the lead must be saved whatever happens here
    end;
  end;
  return new;
end $$;

create trigger crm_lead_intake after insert on public.driver_leads
  for each row execute function public.crm_on_lead_insert();

-- Recovery: picks up any lead the trigger could not file. Idempotent (lead_id is unique).
create function public.crm_intake_sweep() returns int
language plpgsql security definer set search_path = public as $$
declare s public.crm_settings; r record; n int := 0;
begin
  select * into s from public.crm_settings where id = 1;
  if s.intake_mode = 'off' or s.test_fail_intake then return 0; end if;
  for r in
    select l.id from public.driver_leads l
    where l.created_at >= coalesce(s.intake_since, now())
      and (s.intake_mode = 'all' or coalesce(l.test, false))
      and not exists (select 1 from public.crm_applications a where a.lead_id = l.id)
    order by l.created_at limit 200
  loop
    begin
      if public.crm_intake_from_lead(r.id) is not null then n := n + 1; end if;
      update public.crm_intake_errors set resolved_at = now() where lead_id = r.id and resolved_at is null;
    exception when others then
      if not exists (select 1 from public.crm_intake_errors where lead_id = r.id and resolved_at is null) then
        insert into public.crm_intake_errors (lead_id, error) values (r.id, sqlerrm);
      end if;
    end;
  end loop;
  return n;
end $$;

-- Timers. Phase 2: next-day document follow-up. (Phase 3 adds the 48 h test-result
-- check and the day-30 return.) Safe to run any number of times.
create function public.crm_run_jobs() returns jsonb
language plpgsql security definer set search_path = public as $$
declare a record; n int := 0; before int;
begin
  select count(*) into before from public.crm_tasks where kind = 'docs';
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'docs_requested' loop
    perform public.crm_add_docs_task(a.id);
  end loop;
  select count(*) - before into n from public.crm_tasks where kind = 'docs';
  return jsonb_build_object('docs_tasks_created', n, 'swept_leads', public.crm_intake_sweep(), 'at', now());
end $$;

-- ── 8. Client actions (each checks access first) ─────────────────────────────
create function public.crm_add_manual_lead(
  p_name text, p_phone text, p_source text, p_owner_name text default null,
  p_meta_lead_id text default null, p_sms_consent boolean default false, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_actor text; v_owner uuid; v_att uuid; v_is_test boolean; r record;
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  if p_source not in ('Indeed','Meta','Craigslist','Referral','Direct','Phone call','Other') then
    raise exception 'Pick the original source.' using errcode = '22023';
  end if;
  if p_owner_name is not null then
    select user_id into v_owner from public.crm_team where display_name = p_owner_name and active;
    if v_owner is null then raise exception 'Unknown recruiter "%".', p_owner_name using errcode = '22023'; end if;
  else
    select user_id into v_owner from public.crm_team where user_id = auth.uid() and active;
  end if;
  select test_mode into v_is_test from public.crm_settings where id = 1;
  v_att := public.crm_create_application(
    p_name, p_phone, p_source, null, 'manual', v_owner, null, null, null, p_meta_lead_id,
    case when p_source = 'Meta' and nullif(trim(coalesce(p_meta_lead_id, '')), '') is not null then 'allowed' else 'unknown' end,
    coalesce(p_sms_consent, false), v_is_test, now(), v_actor, p_note);
  select ap.ref, a.driver_id, d.review_with, m.full_name as review_name
    into r
    from public.crm_attempts a
    join public.crm_applications ap on ap.id = a.application_id
    join public.crm_drivers d on d.id = a.driver_id
    left join public.crm_drivers m on m.id = d.review_with
   where a.id = v_att;
  return jsonb_build_object('ref', r.ref, 'driver_id', r.driver_id, 'attempt_id', v_att, 'review_with', r.review_name);
end $$;

create function public.crm_log_call(
  p_attempt uuid, p_result text, p_callback_at timestamptz default null,
  p_years int default null, p_otr text default null, p_outcome text default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  a public.crm_attempts; d public.crm_drivers; v_actor text; n int; v_owner text;
  v_note text := nullif(left(trim(coalesce(p_note, '')), 200), '');
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  select * into a from public.crm_attempts where id = p_attempt for update;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  select * into d from public.crm_drivers where id = a.driver_id for update;
  if d.phone_bad and p_result <> 'wrong' then
    raise exception 'This number is flagged as wrong. Correct it before calling.' using errcode = 'P0001';
  end if;
  select display_name into v_owner from public.crm_team where user_id = a.owner_id;

  if p_result = 'no_answer' then
    select count(*) + 1 into n from public.crm_activities where attempt_id = a.id and kind = 'call' and body like 'No answer%';
    perform public.crm_log(a.id, 'call', 'No answer (try #' || n || ') — follow-up stays open' || coalesce(' · ' || v_note, ''), v_actor);
    return jsonb_build_object('msg', 'No answer logged. The follow-up stays open.');

  elsif p_result = 'callback' then
    perform public.crm_add_callback(a.id, p_callback_at, v_note, v_actor);
    return jsonb_build_object('msg', 'Callback set. It shows in ' || coalesce(v_owner || '''s queue', 'the team queue') || ' and the team view.');

  elsif p_result = 'wrong' then
    update public.crm_drivers set phone_bad = true where id = d.id;
    perform public.crm_log(a.id, 'flag', 'Wrong number — calls and texts blocked until corrected', v_actor);
    return jsonb_build_object('msg', 'Number flagged. Calls and texts are blocked until it is corrected.');

  elsif p_result = 'answered' then
    if p_otr is not null and p_otr not in ('yes', 'no', 'unsure') then raise exception 'Bad OTR value.' using errcode = '22023'; end if;
    if p_years is not null and (p_years < 0 or p_years > 70) then raise exception 'Years of driving looks wrong.' using errcode = '22023'; end if;
    update public.crm_drivers set years_experience = coalesce(p_years, years_experience),
                                  otr_interest = coalesce(p_otr, otr_interest) where id = d.id;
    perform public.crm_log(a.id, 'call', 'Answered' || coalesce(' · ' || p_years || ' yrs driving', '')
      || coalesce(' · OTR lease interest: ' || p_otr, '') || coalesce(' · ' || v_note, ''), v_actor);
    update public.crm_tasks set status = 'done', done_at = now(), done_by = v_actor, how = 'Answered call'
      where attempt_id = a.id and kind = 'callback' and status = 'open' and due_at <= now() + interval '1 day';
    if a.milestone = 'app_received' then perform public.crm_set_milestone(a.id, 'first_conv'); end if;
    if p_outcome in ('proceed_docs', 'proceed') then perform public.crm_wants_internal(a.id, v_actor); end if;
    if p_outcome = 'proceed_docs' then
      perform public.crm_set_milestone(a.id, 'docs_requested', 'via IntelliApp, text or email');
      perform public.crm_add_docs_task(a.id);
      return jsonb_build_object('msg', 'Documents requested. If they are not in by tomorrow '
        || (select doc_reminder_hour from public.crm_settings where id = 1) || ':00, ' || coalesce(v_owner, 'the owner') || ' gets a follow-up.');
    elsif p_outcome = 'callback' then
      perform public.crm_add_callback(a.id, p_callback_at, null, v_actor);
      return jsonb_build_object('msg', 'Conversation recorded and callback set.');
    elsif p_outcome = 'proceed' then
      return jsonb_build_object('msg', 'First conversation recorded. Driver wants to proceed.');
    end if;
    return jsonb_build_object('msg', 'Conversation recorded.');
  end if;
  raise exception 'Unknown call result.' using errcode = '22023';
end $$;

create function public.crm_request_docs(p_attempt uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_owner text;
begin
  perform public.crm_require();
  select * into a from public.crm_attempts where id = p_attempt;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  if a.milestone <> 'first_conv' then raise exception 'Documents are requested after the first conversation.' using errcode = 'P0001'; end if;
  perform public.crm_set_milestone(a.id, 'docs_requested', 'via IntelliApp, text or email');
  perform public.crm_add_docs_task(a.id);
  select display_name into v_owner from public.crm_team where user_id = a.owner_id;
  return jsonb_build_object('msg', 'Documents requested. If they are not in by tomorrow '
    || (select doc_reminder_hour from public.crm_settings where id = 1) || ':00, ' || coalesce(v_owner, 'the owner') || ' gets a follow-up.');
end $$;

create function public.crm_record_wants(p_attempt uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts;
begin
  perform public.crm_require();
  select * into a from public.crm_attempts where id = p_attempt;
  if not found or a.status <> 'open' then raise exception 'This attempt is not open.' using errcode = 'P0001'; end if;
  if public.crm_wants_internal(a.id, public.crm_actor_name()) then
    return jsonb_build_object('msg', 'Recorded: driver wants to proceed.');
  end if;
  return jsonb_build_object('msg', 'Already recorded.');
end $$;

create function public.crm_docs_received(p_attempt uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public.crm_require();
  perform public.crm_set_milestone(p_attempt, 'mvr_review', 'documents received');
  return jsonb_build_object('msg', 'Documents received. The document follow-up is resolved; MVR review is next.');
end $$;

create function public.crm_correct_phone(p_driver uuid, p_phone text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d public.crm_drivers; v text := public.crm_norm_phone(p_phone); a uuid;
begin
  perform public.crm_require();
  if v is null then raise exception 'Enter a 10-digit US phone number.' using errcode = '22023'; end if;
  select * into d from public.crm_drivers where id = p_driver for update;
  if not found then raise exception 'Driver not found.' using errcode = 'P0001'; end if;
  update public.crm_drivers set phone = v, phone_bad = false where id = p_driver;
  select id into a from public.crm_attempts where driver_id = p_driver order by n desc limit 1;
  perform public.crm_log(a, 'flag', 'Number corrected: ' || d.phone || ' → ' || v);
  return jsonb_build_object('msg', 'Number corrected. Calls and texts are allowed again.');
end $$;

-- ── 9. Row-level security: read through crm_can_read(), write only via functions
alter table public.crm_settings           enable row level security;
alter table public.crm_team               enable row level security;
alter table public.crm_drivers            enable row level security;
alter table public.crm_applications       enable row level security;
alter table public.crm_attempts           enable row level security;
alter table public.crm_attempt_milestones enable row level security;
alter table public.crm_activities         enable row level security;
alter table public.crm_tasks              enable row level security;
alter table public.crm_intake_errors      enable row level security;

create policy crm_settings_read  on public.crm_settings           for select to authenticated using (public.crm_can_read());
create policy crm_settings_admin on public.crm_settings           for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy crm_team_read      on public.crm_team               for select to authenticated using (public.crm_can_read());
create policy crm_team_admin_ins on public.crm_team               for insert to authenticated with check (public.is_admin());
create policy crm_team_admin_upd on public.crm_team               for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy crm_team_admin_del on public.crm_team               for delete to authenticated using (public.is_admin());
create policy crm_drivers_read   on public.crm_drivers            for select to authenticated using (public.crm_can_read());
create policy crm_apps_read      on public.crm_applications       for select to authenticated using (public.crm_can_read());
create policy crm_attempts_read  on public.crm_attempts           for select to authenticated using (public.crm_can_read());
create policy crm_ms_read        on public.crm_attempt_milestones for select to authenticated using (public.crm_can_read());
create policy crm_acts_read      on public.crm_activities         for select to authenticated using (public.crm_can_read());
create policy crm_tasks_read     on public.crm_tasks              for select to authenticated using (public.crm_can_read());
create policy crm_errors_read    on public.crm_intake_errors      for select to authenticated using (public.crm_can_read());

-- ── 10. Function permissions. New public functions are executable by anon by
-- default (see 018), so lock every one explicitly.
do $$
declare f text;
begin
  -- internal: nobody but the owner, the trigger and pg_cron
  foreach f in array array[
    'crm_tz()', 'crm_next_day_at(timestamptz,int)', 'crm_norm_phone(text)', 'crm_map_source(text)', 'crm_ms_label(text)',
    'crm_log(uuid,text,text,text,jsonb)', 'crm_pick_owner(text)',
    'crm_create_application(text,text,text,text,text,uuid,uuid,text,text,text,text,boolean,boolean,timestamptz,text,text)',
    'crm_set_milestone(uuid,text,text)', 'crm_add_docs_task(uuid)', 'crm_wants_internal(uuid,text)',
    'crm_add_callback(uuid,timestamptz,text,text)', 'crm_intake_from_lead(uuid)', 'crm_on_lead_insert()',
    'crm_intake_sweep()', 'crm_run_jobs()', 'crm_require()', 'crm_actor_name()']
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
  -- signed-in users only; each checks crm_can_read() itself
  foreach f in array array[
    'crm_can_read()', 'crm_whoami()',
    'crm_add_manual_lead(text,text,text,text,text,boolean,text)',
    'crm_log_call(uuid,text,timestamptz,int,text,text,text)',
    'crm_request_docs(uuid)', 'crm_record_wants(uuid)', 'crm_docs_received(uuid)', 'crm_correct_phone(uuid,text)']
  loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

revoke all on public.crm_settings, public.crm_team, public.crm_drivers, public.crm_applications, public.crm_attempts,
              public.crm_attempt_milestones, public.crm_activities, public.crm_tasks, public.crm_intake_errors from anon;
revoke usage on sequence public.crm_app_seq from anon, authenticated;

-- ── 11. Scheduler: intake recovery + timers every 5 minutes ──────────────────
select cron.schedule('crm-jobs', '*/5 * * * *', $cron$select public.crm_run_jobs()$cron$);
