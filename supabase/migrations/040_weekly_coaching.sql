-- ================================================================
-- Migration 040 — weekly coaching (2026-12-30)
--
-- 1. truck_drivers  who had which truck, from when to when. Filled by triggers.
--                   Samsara knows trucks only, so without this a driver could be
--                   judged on a week when someone else was driving.
-- 2. coach_weeks    per truck and week (Monday to Sunday, Chicago) what Samsara
--                   measured. Written by samsara-poll only.
-- 3. coach_marks    what an admin did with it: done, skipped, camera was wrong.
--
-- Additive. Nobody is texted. Run before deploying samsara-poll.
-- ================================================================
create table if not exists public.truck_drivers (
  id           bigint generated always as identity primary key,
  vehicle_id   uuid references public.vehicles(id) on delete set null,
  truck_number text,
  driver_id    uuid references public.drivers(id) on delete set null,
  driver_name  text not null,                       -- stays when the driver is deleted
  from_at      timestamptz not null,
  approx       boolean not null default false,      -- true: "known since", the real start may be earlier
  to_at        timestamptz
);
create unique index if not exists truck_drivers_open_idx on public.truck_drivers (vehicle_id) where to_at is null;
create index if not exists truck_drivers_vehicle_idx on public.truck_drivers (vehicle_id, from_at desc);

create or replace function public.track_truck_driver() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- Whatever goes wrong here must never stop an edit of a truck or a driver.
  begin
    if tg_table_name = 'drivers' then
      update public.truck_drivers set to_at = now() where driver_id = old.id and to_at is null;
    elsif tg_op = 'DELETE' then
      update public.truck_drivers set to_at = now() where vehicle_id = old.id and to_at is null;
    elsif tg_op = 'INSERT' or new.assigned_driver_id is distinct from old.assigned_driver_id
                           or new.truck_number is distinct from old.truck_number then
      update public.truck_drivers set to_at = now() where vehicle_id = new.id and to_at is null;
      if new.assigned_driver_id is not null then
        -- Put back within a day (a wrong click): the old period goes on.
        update public.truck_drivers set to_at = null where id = (
          select t.id from public.truck_drivers t
          where t.vehicle_id = new.id and t.driver_id = new.assigned_driver_id
            and t.truck_number is not distinct from new.truck_number and t.to_at > now() - interval '24 hours'
          order by t.to_at desc, t.id desc limit 1);
        if not found then
          insert into public.truck_drivers (vehicle_id, truck_number, driver_id, driver_name, from_at)
          select new.id, new.truck_number, d.id, d.name, now() from public.drivers d where d.id = new.assigned_driver_id;
        end if;
      end if;
    end if;
  exception when others then raise warning 'truck_drivers: %', sqlerrm;
  end;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
revoke all on function public.track_truck_driver() from public, anon, authenticated;

drop trigger if exists track_truck_driver_change on public.vehicles;
create trigger track_truck_driver_change after insert or update of assigned_driver_id, truck_number on public.vehicles
  for each row execute function public.track_truck_driver();
-- Before, because the foreign keys above empty vehicle_id and driver_id during the delete.
drop trigger if exists track_truck_driver_gone on public.vehicles;
create trigger track_truck_driver_gone before delete on public.vehicles
  for each row execute function public.track_truck_driver();
drop trigger if exists track_truck_driver_gone on public.drivers;
create trigger track_truck_driver_gone before delete on public.drivers
  for each row execute function public.track_truck_driver();

-- The start for today's drivers: the first day FleetGuard saw them on this truck,
-- but not before the last trace of anybody else on it.
insert into public.truck_drivers (vehicle_id, truck_number, driver_id, driver_name, from_at, approx)
select v.id, v.truck_number, d.id, d.name, greatest(coalesce(mine.at, d.created_at), d.created_at, others.at), true
from public.vehicles v
join public.drivers d on d.id = v.assigned_driver_id
cross join lateral (select min(x.at) at from (
  select min(submitted_at) at from public.inspections where vehicle_id = v.id and driver_id = d.id
  union all select min(created_at) from public.sms_notifications where vehicle_id = v.id and driver_id = d.id
  union all select min(created_at) from public.link_sends where vehicle_id = v.id and driver_id = d.id) x) mine
cross join lateral (select max(x.at) at from (
  select max(submitted_at) at from public.inspections where vehicle_id = v.id and driver_id is distinct from d.id
  union all select max(created_at) from public.sms_notifications where vehicle_id = v.id and driver_id is distinct from d.id
  union all select max(created_at) from public.link_sends where vehicle_id = v.id and driver_id is distinct from d.id) x) others
where not exists (select 1 from public.truck_drivers t where t.vehicle_id = v.id);

create table if not exists public.coach_weeks (
  vehicle_id   uuid not null references public.vehicles(id) on delete cascade,
  week_start   date not null check (extract(isodow from week_start) = 1),
  truck_number text not null,
  miles        int  not null,
  drive_min    int  not null,
  light_min    int  not null,      -- max speed is left out: it overlaps these three
  moderate_min int  not null,
  heavy_min    int  not null,      -- heavy and severe
  events       jsonb not null,
  final        boolean not null default false,   -- read again after the week had ended
  read_at      timestamptz not null default now(),
  primary key (vehicle_id, week_start)
);

create table if not exists public.coach_marks (
  vehicle_id  uuid not null references public.vehicles(id) on delete cascade,
  week_start  date not null,
  driver_name text,
  action      text not null check (action in ('call','tip','thanks','summary')),
  state       text not null check (state in ('open','done','skipped','wrong')),
  by_email    text,
  at          timestamptz not null default now(),
  primary key (vehicle_id, week_start)
);

alter table public.samsara_config
  add column if not exists weeks_read_at timestamptz,
  add column if not exists weeks_error   text;

alter table public.truck_drivers enable row level security;
alter table public.coach_weeks   enable row level security;
alter table public.coach_marks   enable row level security;
revoke all on public.truck_drivers, public.coach_weeks, public.coach_marks from anon, authenticated;
grant select on public.truck_drivers, public.coach_weeks to authenticated;
grant select, insert, update on public.coach_marks to authenticated;

drop policy if exists truck_drivers_select_staff on public.truck_drivers;
create policy truck_drivers_select_staff on public.truck_drivers for select to authenticated using (public.is_staff());
drop policy if exists coach_weeks_select_admin on public.coach_weeks;
create policy coach_weeks_select_admin on public.coach_weeks for select to authenticated using (public.is_admin());
drop policy if exists coach_marks_admin on public.coach_marks;
create policy coach_marks_admin on public.coach_marks for all to authenticated using (public.is_admin()) with check (public.is_admin());
