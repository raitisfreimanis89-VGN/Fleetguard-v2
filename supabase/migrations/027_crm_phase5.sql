-- 027_crm_phase5.sql: VGN recruiting CRM, Phase 5: inactive outreach + Meta feedback.
-- Applied 2026-12-04 as crm_phase5 plus three follow-ups found by testing
-- (crm_phase5_enrol_state_fix, crm_phase5_save_email_only,
-- crm_phase5_test_records_only). This file is the combined final state.
-- TEST MODE ONLY. The settings constraints allow outreach_mode 'off' | 'test' and
-- meta_mode 'off' | 'test': there is no 'live'. In test mode a FAKE transport
-- marks messages "sent (test)" and Meta events "accepted (test)". Nothing leaves
-- the database. A real provider (SMS/email) and Meta's Conversions API need VGN's
-- accounts, an Edge Function adapter and a separate, approved migration.
--
-- Test mode touches TEST records only (website test leads, or leads entered while
-- CRM test mode is on). Real drivers are never enrolled until live sending exists.
-- Meta "accepted_test" is a separate state from a future real "accepted", so a
-- live sender still sends every event exactly once.
--
-- Outreach: only inactive (not VGN-closed), unclaimed drivers with no other open
-- attempt, per channel only with consent and no opt-out. Every message is
-- re-checked immediately before dispatch. A reply or a claim stops the sequence;
-- an opt-out or a wrong number cancels that channel.
-- Meta: "Driver wants to proceed" is recorded for every source. It is shareable
-- only when the collection context permits it AND there is matching data. Only two
-- things ever create an event: recording "wants to proceed" and entering a Meta
-- Instant Form lead. Screening, notes and qualification never do.

-- ── settings ─────────────────────────────────────────────────────────────────
alter table public.crm_settings
  add column if not exists outreach_mode text not null default 'off' check (outreach_mode in ('off', 'test')),
  add column if not exists outreach_cadence jsonb not null default '[{"day":1,"ch":"sms"},{"day":7,"ch":"email"},{"day":14,"ch":"sms"},{"day":29,"ch":"sms"}]',
  add column if not exists outreach_hour_from int not null default 9 check (outreach_hour_from between 8 and 20),
  add column if not exists outreach_hour_to int not null default 18 check (outreach_hour_to between 9 and 21),
  add column if not exists meta_mode text not null default 'test' check (meta_mode in ('off', 'test')),
  add column if not exists meta_share_website boolean not null default false;   -- VGN confirms the site's privacy notice first

-- ── contact data, click ids ──────────────────────────────────────────────────
alter table public.crm_drivers
  add column if not exists email text check (email is null or email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  add column if not exists email_consent boolean not null default false;
alter table public.crm_applications
  add column if not exists meta_fbc text,
  add column if not exists meta_fbp text;
alter table public.crm_attempts
  add column if not exists outreach_state text not null default 'none'
    check (outreach_state in ('none', 'enrolled', 'stopped', 'not_eligible', 'excluded'));
alter table public.driver_leads
  add column if not exists fbc text,
  add column if not exists fbp text;

-- ── evidence and logs ────────────────────────────────────────────────────────
create table public.crm_consent_log (
  id        bigint generated always as identity primary key,
  driver_id uuid not null references public.crm_drivers(id) on delete cascade,
  channel   text not null check (channel in ('sms', 'email')),
  change    text not null check (change in ('consent', 'optout', 'optin')),
  source    text not null,
  at        timestamptz not null default now(),
  by_name   text not null
);
create index crm_consent_log_driver_idx on public.crm_consent_log (driver_id);

create table public.crm_outreach_messages (
  id                  uuid primary key default gen_random_uuid(),
  attempt_id          uuid not null references public.crm_attempts(id) on delete cascade,
  driver_id           uuid not null references public.crm_drivers(id) on delete cascade,
  channel             text not null check (channel in ('sms', 'email')),
  day                 int  not null,
  due_at              timestamptz not null,
  status              text not null default 'scheduled' check (status in ('scheduled', 'sent_test', 'suppressed', 'failed')),
  reason              text,
  provider            text,
  provider_message_id text unique,
  body                text,
  idem_key            text not null unique,            -- one message per attempt, channel and day
  created_at          timestamptz not null default now(),
  sent_at             timestamptz
);
create index crm_outreach_due_idx on public.crm_outreach_messages (status, due_at);
create index crm_outreach_attempt_idx on public.crm_outreach_messages (attempt_id);

create table public.crm_meta_events (
  id             text primary key,                      -- APP-1001:DriverWantsToProceed, stable across retries
  application_id uuid not null references public.crm_applications(id) on delete cascade,
  attempt_id     uuid references public.crm_attempts(id) on delete set null,
  event_type     text not null check (event_type in ('Lead', 'DriverWantsToProceed')),
  event_time     timestamptz not null default now(),
  delivery       text not null default 'pending' check (delivery in ('pending', 'accepted_test', 'failed')),
  tries          int not null default 0,
  last_error     text,
  test_receipt   text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

alter table public.crm_consent_log enable row level security;
alter table public.crm_outreach_messages enable row level security;
alter table public.crm_meta_events enable row level security;
create policy crm_consent_read  on public.crm_consent_log       for select to authenticated using (public.crm_can_read());
create policy crm_outreach_read on public.crm_outreach_messages for select to authenticated using (public.crm_can_read());
create policy crm_meta_read     on public.crm_meta_events       for select to authenticated using (public.crm_can_read());
revoke all on public.crm_consent_log, public.crm_outreach_messages, public.crm_meta_events from anon;
revoke insert, update, delete, truncate on public.crm_consent_log, public.crm_outreach_messages, public.crm_meta_events from authenticated;

-- ── outreach rules ───────────────────────────────────────────────────────────
-- NULL = may be contacted on this channel now; otherwise the reason it may not.
create function public.crm_outreach_block(p_att uuid, p_channel text) returns text
language plpgsql stable security definer set search_path = public as $$
declare a public.crm_attempts; d public.crm_drivers;
begin
  select * into a from public.crm_attempts where id = p_att;
  if not found then return 'attempt removed'; end if;
  select * into d from public.crm_drivers where id = a.driver_id;
  if a.status = 'closed' then return 'closed by VGN'; end if;
  if a.status <> 'inactive' then return 'attempt is open'; end if;
  if a.claimed_by is not null then return 'claimed by ' || a.claimed_by; end if;
  if exists (select 1 from public.crm_replies r where r.attempt_id = a.id) then return 'driver replied'; end if;
  if exists (select 1 from public.crm_attempts o where o.driver_id = a.driver_id and o.status = 'open') then
    return 'driver has an open attempt';
  end if;
  if p_channel = 'sms' then
    if d.phone_bad then return 'wrong number'; end if;
    if d.sms_opt_out then return 'opted out of texts'; end if;
    if not d.sms_consent then return 'no text consent'; end if;
  else
    if d.email is null then return 'no email address'; end if;
    if d.email_opt_out then return 'opted out of email'; end if;
    if not d.email_consent then return 'no email consent'; end if;
  end if;
  return null;
end $$;

-- Draft wording, to be approved by VGN before any real provider is connected.
create function public.crm_outreach_body(p_att uuid, p_channel text) returns text
language sql stable security definer set search_path = public as $$
  select case when p_channel = 'sms' then
    -- Plain GSM-7, at most 150 characters with the caps below (Google Voice and carriers split at 153).
    'Hi ' || left(split_part(d.full_name, ' ', 1), 15) || ', it''s ' || left(coalesce(t.display_name, 'the team'), 12) ||
    ' at VGN Trucking. Still interested in driving with us? Trucks are ready. Reply YES for a call, or STOP to opt out.'
  else
    'Subject: Still interested in driving with VGN Trucking?' || E'\n\n' ||
    'Hi ' || split_part(d.full_name, ' ', 1) || ',' || E'\n\n' ||
    coalesce(t.display_name, 'The team') || ' here from VGN Trucking. You applied to drive with us a few weeks ago. '
    || 'If you are ready to take another look, reply to this email and we will call you.' || E'\n\n'
    || 'If you would rather not hear from us, reply STOP and we will not email you again.' || E'\n\nVGN Trucking recruiting'
  end
  from public.crm_attempts a join public.crm_drivers d on d.id = a.driver_id
  left join public.crm_team t on t.user_id = coalesce(a.exit_owner_id, a.owner_id)
  where a.id = p_att
$$;

-- Cancel queued messages. Sent ones stay in the log as they were.
create function public.crm_outreach_suppress(p_att uuid, p_driver uuid, p_channel text, p_reason text) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update public.crm_outreach_messages set status = 'suppressed', reason = p_reason
   where status = 'scheduled' and (p_att is null or attempt_id = p_att) and (p_driver is null or driver_id = p_driver)
     and (p_channel is null or channel = p_channel);
  get diagnostics n = row_count;
  return n;
end $$;

-- Triggers, so every path (screens, jobs, a future provider webhook) cancels the same way.
create function public.crm_outreach_on_reply() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.crm_outreach_suppress(new.attempt_id, null, null, 'driver replied');
  update public.crm_attempts set outreach_state = 'stopped' where id = new.attempt_id and outreach_state = 'enrolled';
  return new;
end $$;
create trigger crm_outreach_reply after insert on public.crm_replies for each row execute function public.crm_outreach_on_reply();

create function public.crm_outreach_on_attempt() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.claimed_by is not null and old.claimed_by is null then
    perform public.crm_outreach_suppress(new.id, null, null, 'claimed by ' || new.claimed_by);
    if new.outreach_state = 'enrolled' then new.outreach_state := 'stopped'; end if;
  end if;
  if new.status = 'closed' and old.status <> 'closed' then
    perform public.crm_outreach_suppress(new.id, null, null, 'closed by VGN');
    new.outreach_state := 'excluded';
  end if;
  return new;
end $$;
create trigger crm_outreach_attempt before update on public.crm_attempts for each row execute function public.crm_outreach_on_attempt();

-- A new open attempt for the same driver (claim, or a fresh application) stops older sequences.
create function public.crm_outreach_on_new_attempt() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'open' then
    perform public.crm_outreach_suppress(o.id, null, null, 'driver has an open attempt')
       from public.crm_attempts o where o.driver_id = new.driver_id and o.id <> new.id;
    update public.crm_attempts set outreach_state = 'stopped'
     where driver_id = new.driver_id and id <> new.id and outreach_state = 'enrolled';
  end if;
  return new;
end $$;
create trigger crm_outreach_new_attempt after insert on public.crm_attempts for each row execute function public.crm_outreach_on_new_attempt();

create function public.crm_outreach_on_driver() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.sms_opt_out and not old.sms_opt_out then perform public.crm_outreach_suppress(null, new.id, 'sms', 'opted out of texts'); end if;
  if new.phone_bad and not old.phone_bad then perform public.crm_outreach_suppress(null, new.id, 'sms', 'wrong number'); end if;
  if new.email_opt_out and not old.email_opt_out then perform public.crm_outreach_suppress(null, new.id, 'email', 'opted out of email'); end if;
  return new;
end $$;
create trigger crm_outreach_driver after update on public.crm_drivers for each row execute function public.crm_outreach_on_driver();

-- ── Meta rules ───────────────────────────────────────────────────────────────
-- Worked out when read, so a later permission change applies to waiting events.
create function public.crm_meta_eligibility(p_event text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare e public.crm_meta_events; ap public.crm_applications; s public.crm_settings;
begin
  select * into e from public.crm_meta_events where id = p_event;
  select * into ap from public.crm_applications where id = e.application_id;
  select * into s from public.crm_settings where id = 1;
  if ap.share_status = 'no' then
    return jsonb_build_object('code', 'withheld', 'label', 'Withheld: sharing was refused for this lead');
  end if;
  if ap.meta_lead_id is not null then                              -- Meta Instant Form: Meta's own lead
    return jsonb_build_object('code', 'ready', 'label', 'Ready (Instant Form lead ' || ap.meta_lead_id || ')');
  end if;
  if ap.intake = 'form' then                                       -- FleetGuards website
    if not s.meta_share_website then
      return jsonb_build_object('code', 'withheld', 'label', 'Withheld: website sharing not confirmed by VGN yet');
    end if;
    if ap.meta_fbc is null and ap.meta_fbp is null then
      return jsonb_build_object('code', 'needs_match', 'label', 'Needs match data: no Meta click or browser ID on this application');
    end if;
    return jsonb_build_object('code', 'ready', 'label', 'Ready (website, Meta click/browser ID)');
  end if;
  if ap.source = 'Meta' then
    return jsonb_build_object('code', 'needs_match', 'label', 'Needs the Instant Form lead ID');
  end if;
  return jsonb_build_object('code', 'internal', 'label', 'Internal only: ' || ap.source || ' lead, never sent to Meta');
end $$;

-- The ONLY fields that may leave. Phone is SHA-256 hashed (digits with country code).
create function public.crm_meta_payload_internal(p_event text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare e public.crm_meta_events; ap public.crm_applications; d public.crm_drivers; ud jsonb;
begin
  select * into e from public.crm_meta_events where id = p_event;
  if not found then return null; end if;
  select * into ap from public.crm_applications where id = e.application_id;
  select * into d from public.crm_drivers where id = ap.driver_id;
  ud := jsonb_build_object('ph', jsonb_build_array(encode(extensions.digest(regexp_replace(d.phone, '\D', '', 'g'), 'sha256'), 'hex')));
  if ap.meta_fbc is not null then ud := ud || jsonb_build_object('fbc', ap.meta_fbc); end if;
  if ap.meta_fbp is not null then ud := ud || jsonb_build_object('fbp', ap.meta_fbp); end if;
  if ap.meta_lead_id is not null then ud := ud || jsonb_build_object('lead_id', ap.meta_lead_id); end if;
  return jsonb_build_object(
    'event_name', e.event_type, 'event_time', floor(extract(epoch from e.event_time))::bigint, 'event_id', e.id,
    'action_source', 'system_generated', 'user_data', ud,
    'custom_data', jsonb_build_object('lead_event_source', 'FleetGuards CRM', 'event_source', 'crm'));
end $$;

-- Event creation: only these two triggers insert into crm_meta_events.
create function public.crm_meta_on_wants() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.wants_at is not null and old.wants_at is null then
    insert into public.crm_meta_events (id, application_id, attempt_id, event_type, event_time)
    select ap.ref || ':DriverWantsToProceed', ap.id, new.id, 'DriverWantsToProceed', new.wants_at
      from public.crm_applications ap where ap.id = new.application_id
    on conflict (id) do nothing;                                  -- a later attempt never creates a second one
  end if;
  return new;
end $$;
create trigger crm_meta_wants after update of wants_at on public.crm_attempts for each row execute function public.crm_meta_on_wants();

create function public.crm_meta_on_instant_lead() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.meta_lead_id is not null then
    insert into public.crm_meta_events (id, application_id, event_type, event_time)
    values (new.ref || ':Lead', new.id, 'Lead', new.received_at) on conflict (id) do nothing;
  end if;
  return new;
end $$;
create trigger crm_meta_instant_lead after insert on public.crm_applications for each row execute function public.crm_meta_on_instant_lead();

-- ── client actions (each checks access first) ───────────────────────────────
create function public.crm_meta_list() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.crm_require();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', e.id, 'event_type', e.event_type, 'event_time', e.event_time, 'delivery', e.delivery,
             'tries', e.tries, 'last_error', e.last_error, 'test_receipt', e.test_receipt, 'updated_at', e.updated_at,
             'ref', ap.ref, 'source', ap.source, 'intake', ap.intake, 'driver_id', ap.driver_id, 'driver', d.full_name,
             'eligibility', public.crm_meta_eligibility(e.id), 'payload', public.crm_meta_payload_internal(e.id))
           order by e.event_time desc)
      from public.crm_meta_events e join public.crm_applications ap on ap.id = e.application_id
      join public.crm_drivers d on d.id = ap.driver_id), '[]'::jsonb);
end $$;

-- Fake transport for Meta: never calls Meta. Retries keep the same event id.
create function public.crm_meta_send_test(p_event text, p_simulate_failure boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e public.crm_meta_events; el jsonb; s public.crm_settings;
begin
  perform public.crm_require();
  select * into s from public.crm_settings where id = 1;
  if s.meta_mode <> 'test' then raise exception 'Meta feedback is switched off in CRM settings.' using errcode = 'P0001'; end if;
  select * into e from public.crm_meta_events where id = p_event for update;
  if not found then raise exception 'Event not found.' using errcode = 'P0001'; end if;
  if e.delivery = 'accepted_test' then
    return jsonb_build_object('msg', 'Already accepted by the test transport. A repeat would carry the same event ID, so Meta would count it once.');
  end if;
  el := public.crm_meta_eligibility(p_event);
  if el->>'code' <> 'ready' then raise exception 'Not sent. %', el->>'label' using errcode = 'P0001'; end if;
  if coalesce(p_simulate_failure, false) then
    update public.crm_meta_events set tries = tries + 1, delivery = 'failed', last_error = 'Timeout (simulated)', updated_at = now() where id = p_event;
    return jsonb_build_object('msg', 'Simulated timeout. A retry reuses event ID ' || p_event || '.');
  end if;
  update public.crm_meta_events set tries = tries + 1, delivery = 'accepted_test', last_error = null,
         test_receipt = 'FAKE-' || to_char(now() at time zone 'UTC', 'YYYYMMDD"T"HH24MISS'), updated_at = now() where id = p_event;
  return jsonb_build_object('msg', 'Accepted by the test transport. Nothing was sent to Meta. Event ID ' || p_event || '.');
end $$;

-- Consent / opt-out with its source, per channel. Opt-out cancels that channel's queue.
create function public.crm_set_contact(p_driver uuid, p_channel text, p_allowed boolean, p_source text, p_email text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare d public.crm_drivers; v_actor text; v_src text := nullif(left(trim(coalesce(p_source, '')), 200), '');
        v_email text := nullif(lower(trim(coalesce(p_email, ''))), '');
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  if p_channel not in ('sms', 'email') then raise exception 'Bad channel.' using errcode = '22023'; end if;
  select * into d from public.crm_drivers where id = p_driver for update;
  if not found then raise exception 'Driver not found.' using errcode = 'P0001'; end if;
  if v_email is not null and v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email address does not look right.' using errcode = 'P0001'; end if;
  -- p_allowed null: only save the email address; consent stays as it is.
  if p_allowed is null then
    if p_channel <> 'email' or v_email is null then raise exception 'Enter the email address.' using errcode = 'P0001'; end if;
    update public.crm_drivers set email = v_email where id = p_driver;
    return jsonb_build_object('msg', 'Email saved. Emails are sent only after the driver agrees.');
  end if;
  if v_src is null then raise exception 'Say where this came from, e.g. "driver said on the phone, Dec 4".' using errcode = 'P0001'; end if;
  if p_channel = 'email' and v_email is not null then update public.crm_drivers set email = v_email where id = p_driver; end if;
  if p_allowed then
    if p_channel = 'sms' then
      if d.phone_bad then raise exception 'This number is marked wrong. Correct the phone first.' using errcode = 'P0001'; end if;
      update public.crm_drivers set sms_consent = true, sms_opt_out = false where id = p_driver;
    else
      if coalesce(v_email, d.email) is null then raise exception 'Add an email address first.' using errcode = 'P0001'; end if;
      update public.crm_drivers set email_consent = true, email_opt_out = false where id = p_driver;
    end if;
    insert into public.crm_consent_log (driver_id, channel, change, source, by_name)
      values (p_driver, p_channel, case when (p_channel = 'sms' and d.sms_opt_out) or (p_channel = 'email' and d.email_opt_out) then 'optin' else 'consent' end, v_src, v_actor);
  else
    if p_channel = 'sms' then update public.crm_drivers set sms_opt_out = true where id = p_driver;
    else update public.crm_drivers set email_opt_out = true where id = p_driver; end if;
    insert into public.crm_consent_log (driver_id, channel, change, source, by_name) values (p_driver, p_channel, 'optout', v_src, v_actor);
  end if;
  return jsonb_build_object('msg', case when p_allowed then (case when p_channel = 'sms' then 'Texts' else 'Emails' end) || ' allowed. Recorded with the source.'
                                        else 'Opted out of ' || (case when p_channel = 'sms' then 'texts' else 'email' end) || '. Queued messages on that channel are cancelled.' end);
end $$;

-- What the driver would get on each channel, and why not if blocked.
create function public.crm_outreach_preview(p_attempt uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.crm_require();
  return jsonb_build_object(
    'sms',   jsonb_build_object('block', public.crm_outreach_block(p_attempt, 'sms'),   'body', public.crm_outreach_body(p_attempt, 'sms')),
    'email', jsonb_build_object('block', public.crm_outreach_block(p_attempt, 'email'), 'body', public.crm_outreach_body(p_attempt, 'email')));
end $$;

-- Test mode only: pretend the provider delivered an inbound reply or STOP.
create function public.crm_outreach_simulate(p_attempt uuid, p_kind text, p_text text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s public.crm_settings; a public.crm_attempts;
begin
  perform public.crm_require();
  select * into s from public.crm_settings where id = 1;
  if s.outreach_mode <> 'test' then raise exception 'Simulation works only while outreach is in test mode.' using errcode = 'P0001'; end if;
  select * into a from public.crm_attempts where id = p_attempt;
  if not found then raise exception 'Attempt not found.' using errcode = 'P0001'; end if;
  if not a.is_test then raise exception 'Simulation works only on TEST records, never on a real driver.' using errcode = 'P0001'; end if;
  if p_kind = 'stop' then
    if (select sms_opt_out from public.crm_drivers where id = a.driver_id) then
      return jsonb_build_object('msg', 'Already opted out of texts.');
    end if;
    update public.crm_drivers set sms_opt_out = true where id = a.driver_id;
    insert into public.crm_consent_log (driver_id, channel, change, source, by_name) values (a.driver_id, 'sms', 'optout', 'Replied STOP (simulated)', 'System');
    perform public.crm_log(a.id, 'consent', 'Opted out of texts: replied STOP (simulated)', 'System');
    return jsonb_build_object('msg', 'Simulated STOP: texts are off for this driver. Email is unchanged.');
  elsif p_kind = 'reply' then
    return public.crm_record_reply(p_attempt, coalesce(nullif(trim(coalesce(p_text, '')), ''), 'Yes, call me (simulated reply)'), 'sim:' || gen_random_uuid());
  end if;
  raise exception 'Unknown simulation.' using errcode = '22023';
end $$;

-- Admin, test mode: run the scheduled job now instead of waiting up to 5 minutes.
create function public.crm_outreach_tick() returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only.' using errcode = '42501'; end if;
  if (select outreach_mode from public.crm_settings where id = 1) <> 'test' then
    raise exception 'Outreach is off. Switch it to test mode in CRM settings first.' using errcode = 'P0001';
  end if;
  return public.crm_run_jobs();
end $$;

-- ── scheduled job: + outreach enrolment and the fake dispatcher ─────────────
create or replace function public.crm_run_jobs() returns jsonb
language plpgsql security definer set search_path = public as $$
declare a record; m record; c jsonb; n_docs int; n_test int; n_free int := 0; b_docs int; b_test int;
        s public.crm_settings; n_enrolled int := 0; n_sent int := 0; n_supp int := 0; n_new int; blk text; hr int; v_due timestamptz;
begin
  select * into s from public.crm_settings where id = 1;
  select count(*) filter (where kind = 'docs'), count(*) filter (where kind = 'test_result') into b_docs, b_test from public.crm_tasks;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'docs_requested' loop perform public.crm_add_docs_task(a.id); end loop;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'dt_completed' and test_done_at is not null loop perform public.crm_add_test_task(a.id); end loop;
  select count(*) filter (where kind = 'docs') - b_docs, count(*) filter (where kind = 'test_result') - b_test into n_docs, n_test from public.crm_tasks;
  -- Day 30: an inactive, unclaimed, not-yet-released driver enters the free queue ONCE.
  for a in
    update public.crm_attempts set is_free = true, free_at = return_at, free_why = 'Day ' || s.return_days || ' — no reply'
     where status = 'inactive' and not is_free and claimed_by is null and free_at is null and return_at is not null and return_at <= now()
     returning id
  loop
    perform public.crm_log(a.id, 'free', 'Released to the free-lead queue (day ' || s.return_days || ')', 'System');
    n_free := n_free + 1;
  end loop;

  if s.outreach_mode = 'test' then
    -- Enrol: schedule the cadence steps still ahead, on channels allowed right now.
    -- Test mode works on TEST records only, so real drivers never get stand-in
    -- history and nothing is marked "sent" that a real sender would then skip.
    for a in select id, driver_id, exit_at from public.crm_attempts
              where status = 'inactive' and outreach_state = 'none' and claimed_by is null and exit_at is not null and is_test loop
      n_new := 0;
      for c in select * from jsonb_array_elements(s.outreach_cadence) loop
        v_due := (date_trunc('day', a.exit_at at time zone s.timezone) + make_interval(days => (c->>'day')::int, hours => 10)) at time zone s.timezone;
        if v_due > now() and public.crm_outreach_block(a.id, c->>'ch') is null then
          insert into public.crm_outreach_messages (attempt_id, driver_id, channel, day, due_at, idem_key)
          values (a.id, a.driver_id, c->>'ch', (c->>'day')::int, v_due, a.id || ':' || (c->>'ch') || ':' || (c->>'day'))
          on conflict (idem_key) do nothing;
          if found then n_new := n_new + 1; end if;
        end if;
      end loop;
      -- Existing rows count too, so a repeated enrolment (a race) never downgrades the state.
      update public.crm_attempts set outreach_state = case when n_new > 0 or exists (
               select 1 from public.crm_outreach_messages where attempt_id = a.id) then 'enrolled' else 'not_eligible' end
       where id = a.id;
      if n_new > 0 then
        n_enrolled := n_enrolled + 1;
        perform public.crm_log(a.id, 'outreach', 'Inactive outreach scheduled: ' || n_new || ' message(s), test mode', 'System');
      end if;
    end loop;
    -- Dispatch due messages inside the sending hours, re-checking each one right before it goes.
    hr := extract(hour from now() at time zone s.timezone)::int;
    if hr >= s.outreach_hour_from and hr < s.outreach_hour_to then
      for m in select * from public.crm_outreach_messages where status = 'scheduled' and due_at <= now() order by due_at limit 50 for update skip locked loop
        blk := public.crm_outreach_block(m.attempt_id, m.channel);
        if blk is null and m.due_at < now() - interval '24 hours' then blk := 'missed its day (outreach was off)'; end if;
        if blk is null and not coalesce((select is_test from public.crm_attempts where id = m.attempt_id), false) then
          blk := 'real driver: test mode never sends';
        end if;
        if blk is not null then
          update public.crm_outreach_messages set status = 'suppressed', reason = blk where id = m.id;
          n_supp := n_supp + 1;
        else
          update public.crm_outreach_messages set status = 'sent_test', provider = 'fake', provider_message_id = 'fake-' || m.id,
                 body = public.crm_outreach_body(m.attempt_id, m.channel), sent_at = now() where id = m.id;
          perform public.crm_log(m.attempt_id, 'outreach', 'Day ' || m.day || ' ' || case when m.channel = 'sms' then 'text' else 'email' end
                                 || ' sent by the TEST transport (nothing reached the driver)', 'System');
          n_sent := n_sent + 1;
        end if;
      end loop;
    end if;
  end if;
  return jsonb_build_object('docs_tasks_created', n_docs, 'test_tasks_created', n_test, 'released_day30', n_free,
                            'outreach_enrolled', n_enrolled, 'outreach_sent_test', n_sent, 'outreach_suppressed', n_supp,
                            'swept_leads', public.crm_intake_sweep(), 'at', now());
end $$;

-- Website intake: also keep the Meta click/browser ids the form captured.
create or replace function public.crm_intake_from_lead(p_lead uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare l public.driver_leads; s public.crm_settings; v_att uuid;
begin
  select * into s from public.crm_settings where id = 1;
  if s.test_fail_intake then raise exception 'simulated CRM write failure (test switch on)'; end if;
  if exists (select 1 from public.crm_applications where lead_id = p_lead) then return null; end if;
  select * into l from public.driver_leads where id = p_lead;
  if not found then return null; end if;
  v_att := public.crm_create_application(
    l.full_name, l.phone, public.crm_map_source(l.source), nullif(concat_ws(' / ', l.source, l.utm_source), ''),
    'form', public.crm_pick_owner(l.recruiter), l.id, l.recruiter, l.program, null, 'unknown',
    coalesce(l.consent, false), coalesce(l.test, false), l.created_at, 'System', null);
  if l.fbc is not null or l.fbp is not null then
    update public.crm_applications set meta_fbc = left(l.fbc, 300), meta_fbp = left(l.fbp, 300), meta_click_id = (l.fbc is not null)
     where lead_id = p_lead;
  end if;
  return v_att;
end $$;

-- ── permissions (new public functions are anon-executable by default) ─────
do $$
declare f text;
begin
  foreach f in array array['crm_outreach_block(uuid,text)', 'crm_outreach_body(uuid,text)', 'crm_outreach_suppress(uuid,uuid,text,text)',
    'crm_outreach_on_reply()', 'crm_outreach_on_attempt()', 'crm_outreach_on_new_attempt()', 'crm_outreach_on_driver()',
    'crm_meta_eligibility(text)', 'crm_meta_payload_internal(text)', 'crm_meta_on_wants()', 'crm_meta_on_instant_lead()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['crm_meta_list()', 'crm_meta_send_test(text,boolean)', 'crm_set_contact(uuid,text,boolean,text,text)',
    'crm_outreach_preview(uuid)', 'crm_outreach_simulate(uuid,text,text)', 'crm_outreach_tick()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
revoke all on function public.crm_run_jobs() from public, anon, authenticated;
revoke all on function public.crm_intake_from_lead(uuid) from public, anon, authenticated;
