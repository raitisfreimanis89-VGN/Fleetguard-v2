-- ================================================================
-- Migration 037 — truck miles from Samsara (2026-12-30)
--
-- samsara-poll reads every truck's odometer about once an hour and keeps one
-- line per truck and Chicago day (the last reading of that day).
-- Not in mileage_records: the app loads that whole table every 30 seconds, and
-- it holds what drivers type in the pre-trip, typing mistakes included.
-- Additive only.
-- ================================================================
create table if not exists public.truck_miles (
  vehicle_id uuid not null references public.vehicles(id) on delete cascade,
  day        date not null,                 -- Chicago day of read_at
  miles      int  not null check (miles between 1 and 9999999),
  read_at    timestamptz not null,          -- when the truck reported it
  primary key (vehicle_id, day)
);
alter table public.truck_miles enable row level security;
revoke all on public.truck_miles from anon, authenticated;
grant select on public.truck_miles to authenticated;
grant all on public.truck_miles to service_role;
drop policy if exists truck_miles_select_staff on public.truck_miles;
create policy truck_miles_select_staff on public.truck_miles for select to authenticated using (public.is_staff());

-- The newest reading of each truck, for the page. Runs with the reader's own rights.
create or replace view public.truck_miles_now with (security_invoker = true) as
  select distinct on (vehicle_id) vehicle_id, miles, read_at
  from public.truck_miles order by vehicle_id, day desc;
revoke all on public.truck_miles_now from anon, authenticated;
grant select on public.truck_miles_now to authenticated, service_role;

alter table public.samsara_config
  add column if not exists miles_read_at timestamptz,   -- last time the odometers were read
  add column if not exists miles_error   text;
