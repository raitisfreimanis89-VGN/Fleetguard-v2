-- ================================================================
-- Migration 041 — Progress page (2026-12-30)
--
-- One row per week (Monday to Sunday, Chicago): how many trucks were on the road,
-- how many did a pre-trip, how many brake and yard checks were overdue. Vacations
-- and trucks in the shop change every day, so this cannot be worked out later; an
-- hourly job writes the running week, and Sunday night's row stays.
--
-- Additive. Texts nobody. Switch off: select cron.unschedule('progress-week');
-- ================================================================
create table if not exists public.progress_weeks (
  week_start     date primary key check (extract(isodow from week_start) = 1),
  active_trucks  int,                    -- null: not recorded at the time
  pretrip_trucks int not null,
  brake_overdue  int,
  yard_overdue   int,
  saved_at       timestamptz not null default now()
);

create or replace function public.pretrip_trucks(p_week date) returns int
language sql stable security definer set search_path = '' as $$
  select count(distinct i.vehicle_id)::int from public.inspections i
  where i.truck_number not ilike 'TEST%'
    and (i.submitted_at at time zone 'America/Chicago')::date between p_week and p_week + 6;
$$;

create or replace function public.save_progress_week() returns void
language plpgsql security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'America/Chicago')::date;
  week  date := date_trunc('week', now() at time zone 'America/Chicago')::date;
begin
  insert into public.progress_weeks (week_start, active_trucks, pretrip_trucks, brake_overdue, yard_overdue, saved_at)
  select week, count(*), public.pretrip_trucks(week),
         count(*) filter (where t.brake is null or t.brake < today - t.brake_days),
         count(*) filter (where t.yard  is null or t.yard  < today - t.yard_days), now()
  from (
    select
      (select max(b.test_date::date) from public.brake_tests b where b.vehicle_id = v.id) brake,
      -- The same two tables the yard reminders look at.
      greatest((select max(s.service_date::date) from public.service_records s where s.vehicle_id = v.id),
               (select max(m.service_date::date) from public.maintenance_records m where m.vehicle_id = v.id)) yard,
      -- The truck's own limit, else the fleet's, else the built-in one.
      coalesce((select e.interval_days from public.vehicle_effective_schedules e where e.vehicle_id = v.id and e.reminder_type = 'brake_service' limit 1),
               (select r.interval_days from public.reminder_schedules r where r.vehicle_id is null and r.reminder_type = 'brake_service' limit 1), 30) brake_days,
      coalesce((select e.interval_days from public.vehicle_effective_schedules e where e.vehicle_id = v.id and e.reminder_type = 'dot_inspection' limit 1),
               (select r.interval_days from public.reminder_schedules r where r.vehicle_id is null and r.reminder_type = 'dot_inspection' limit 1), 90) yard_days
    from public.vehicles v join public.drivers d on d.id = v.assigned_driver_id
    where v.truck_number not ilike 'TEST%' and not coalesce(d.on_vacation, false) and v.shop_since is null) t
  on conflict (week_start) do update set active_trucks = excluded.active_trucks, pretrip_trucks = excluded.pretrip_trucks,
    brake_overdue = excluded.brake_overdue, yard_overdue = excluded.yard_overdue, saved_at = excluded.saved_at;
  -- A pre-trip done without a signal arrives later: last week's count may still grow for two days.
  if today - week < 2 then
    update public.progress_weeks set pretrip_trucks = public.pretrip_trucks(week - 7) where week_start = week - 7;
  end if;
end $$;
revoke all on function public.pretrip_trucks(date), public.save_progress_week() from public, anon, authenticated;

alter table public.progress_weeks enable row level security;
revoke all on public.progress_weeks from anon, authenticated;
grant select on public.progress_weeks to authenticated;
drop policy if exists progress_weeks_select_admin on public.progress_weeks;
create policy progress_weeks_select_admin on public.progress_weeks for select to authenticated using (public.is_admin());

-- The weeks before: only the pre-trips can still be counted.
insert into public.progress_weeks (week_start, pretrip_trucks)
select w::date, public.pretrip_trucks(w::date) from generate_series(date '2026-11-30', date '2026-12-21', interval '7 days') w
on conflict (week_start) do nothing;
select public.save_progress_week();
select cron.schedule('progress-week', '50 * * * *', 'select public.save_progress_week()');
