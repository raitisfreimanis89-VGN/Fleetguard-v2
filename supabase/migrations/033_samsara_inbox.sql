-- ================================================================
-- Migration 033 — Samsara alerts inbox (2026-12-29)
--
-- Samsara sends major violations (15+ mph over, rolling stop, red light)
-- to the samsara-webhook Edge Function. Each one waits here until an admin
-- presses Send, Log only or Skip on the Safety log page. Nothing is ever
-- texted to a driver without that press.
--
-- 1. samsara_inbox           one row per violation, with the original message.
-- 2. safety_text_templates   the wording per violation. A text can be sent
--                            only after an admin has approved its wording.
-- 3. samsara_config          one row: hash of the shared key, the speeding
--                            limit, when Samsara last called.
--
-- Additive only. Admins can read 1 and 2; every write goes through the Edge
-- Functions (service role). samsara_config has no policy at all, so the key
-- hash is not readable from the browser.
-- ================================================================

create table if not exists public.samsara_inbox (
  id                 uuid primary key default gen_random_uuid(),
  dedup_key          text not null unique,          -- Samsara retries; the same violation lands once
  kind               text not null check (kind in ('speeding','rolling_stop','red_light','other')),
  occurred_at        timestamptz not null,
  received_at        timestamptz not null default now(),
  truck_number       text,
  vehicle_id         uuid references public.vehicles(id) on delete set null,
  driver_id          uuid references public.drivers(id)  on delete set null,
  driver_name        text,
  speed_mph          int,
  limit_mph          int,
  over_mph           int,
  place              text,
  incident_url       text,
  configuration_id   text,                          -- the Samsara automation that sent it
  raw                jsonb not null,
  status             text not null default 'new' check (status in ('new','sending','sent','logged','skipped','failed')),
  message_parts      text[],
  parts_sent         int not null default 0,
  last_error         text,
  safety_event_id    uuid references public.safety_events(id)     on delete set null,
  notification_id    uuid references public.sms_notifications(id) on delete set null,
  handled_by         uuid,
  handled_by_email   text,
  handled_at         timestamptz
);
create index if not exists samsara_inbox_status_idx on public.samsara_inbox (status, occurred_at desc);
create index if not exists samsara_inbox_driver_idx on public.samsara_inbox (driver_id, occurred_at desc);

create table if not exists public.safety_text_templates (
  kind              text primary key check (kind in ('speeding','rolling_stop','red_light')),
  parts             text[] not null check (cardinality(parts) between 1 and 4),
  approved_at       timestamptz,                    -- null = draft, cannot be sent
  approved_by_email text,
  updated_at        timestamptz not null default now()
);

create table if not exists public.samsara_config (
  id               int primary key default 1 check (id = 1),
  key_hash         text,
  key_created_at   timestamptz,
  min_over_mph     int not null default 15 check (min_over_mph between 1 and 40),
  alert_kinds      jsonb not null default '{}'::jsonb,   -- automation id -> kind, learned from the admin's choice
  last_received_at timestamptz,
  last_event_type  text,
  last_unknown_truck text                               -- ignored: not a FleetGuard truck
);

alter table public.samsara_inbox         enable row level security;
alter table public.safety_text_templates enable row level security;
alter table public.samsara_config        enable row level security;

revoke all on public.samsara_inbox, public.safety_text_templates, public.samsara_config from anon, authenticated;
grant select on public.samsara_inbox, public.safety_text_templates to authenticated;

drop policy if exists samsara_inbox_select_admin on public.samsara_inbox;
create policy samsara_inbox_select_admin on public.samsara_inbox
  for select to authenticated using (public.is_admin());
drop policy if exists safety_templates_select_admin on public.safety_text_templates;
create policy safety_templates_select_admin on public.safety_text_templates
  for select to authenticated using (public.is_admin());

insert into public.samsara_config (id) values (1) on conflict (id) do nothing;

-- Drafts only (approved_at stays null): the safety manager sets the final wording.
-- {place} becomes " at <place>" or nothing; the rest are replaced by the values.
insert into public.safety_text_templates (kind, parts) values
('speeding', array[
  '{name}, we received a high-severity Samsara speeding alert: {speed} mph in a {limit} mph zone{place} on {when}.',
  'Excessive speed drastically increases stopping distance and puts your CDL in serious jeopardy. Slow down immediately and maintain posted limits.',
  'We want you home safe. Please reply "OK" once parked to confirm you received this.']),
('rolling_stop', array[
  '{name}, we just received a critical Samsara alert for running a stop sign{place} on {when}.',
  'Failing to come to a complete stop jeopardizes your CDL and our DOT compliance. This has been logged in your safety file.',
  'Make sure you are coming to a complete stop before the white line every single time. Please reply "OK" once parked to confirm you received this.']),
('red_light', array[
  '{name}, we received a severe Samsara alert for running a red light{place} on {when}.',
  'Intersection violations are a top cause of serious crashes, CDL points and suspensions. This has been logged in your safety file.',
  'Please come to a full stop at every red light. Reply "OK" once parked to confirm you received this.'])
on conflict (kind) do nothing;
