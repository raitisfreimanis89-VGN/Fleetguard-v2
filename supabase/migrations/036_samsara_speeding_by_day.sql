-- ================================================================
-- Migration 036 — speeding: one alert per truck and day (2026-12-30)
--
-- Samsara's speeding list has 75 to 97 episodes of 10+ mph over on a normal day.
-- samsara-poll adds them to the truck's waiting alert of that day: the worst one
-- is shown, `times` says how many. trip_keys are the trips already counted, so
-- a handled trip never comes back.
-- org_id is only for links to the Samsara report. Set by hand, not in this file.
-- Additive only.
-- ================================================================
alter table public.samsara_inbox
  add column if not exists times     int    not null default 1,
  add column if not exists trip_keys text[] not null default '{}';
create index if not exists samsara_inbox_trips_idx on public.samsara_inbox using gin (trip_keys);

alter table public.samsara_config add column if not exists org_id text;
