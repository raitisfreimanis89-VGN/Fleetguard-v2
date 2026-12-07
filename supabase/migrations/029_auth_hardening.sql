-- 029_auth_hardening.sql: security fixes found by the 2026-12-04 outside-in check.
-- (Public sign-up was switched off in the Supabase dashboard the same day.)
--
-- 1. A new account's role can no longer be chosen by the person signing up
--    (handle_new_user used raw_user_meta_data->>'role'). Every new account starts
--    as dispatcher; an admin promotes it in the app.
-- 2. Blocking (profiles.banned_at) is enforced by the database, not only by the
--    browser signing the person out: a blocked account reads no fleet data and
--    has no admin rights (is_admin / get_my_role ignore blocked profiles).
-- 3. Housekeeping from the Supabase security advisor: server-only functions are
--    no longer callable through the public API; search_path pinned on the rest.
-- Nothing changes for active admins and dispatchers.

-- ── 1. new accounts ──────────────────────────────────────────────────────────
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, role) values (new.id, new.email, 'dispatcher');
  return new;
end $$;
revoke all on function public.handle_new_user() from public, anon, authenticated;
grant execute on function public.handle_new_user() to supabase_auth_admin;

-- ── 2. blocking is enforced in the database ─────────────────────────────────
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin' and banned_at is null);
$$;

create or replace function public.get_my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid() and banned_at is null;
$$;

-- An active admin or dispatcher.
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and banned_at is null and role in ('admin', 'dispatcher'));
$$;
revoke all on function public.is_staff() from public, anon;
grant execute on function public.is_staff() to authenticated;

-- Fleet lists: "any logged-in account" becomes "active admin or dispatcher".
do $$
declare t text;
begin
  foreach t in array array['brake_tests', 'dot_inspections', 'drivers', 'maintenance_records', 'mileage_records',
                           'tyre_records', 'vehicles', 'inspections', 'link_sends', 'reminder_schedules', 'service_records'] loop
    execute format('drop policy if exists %I on public.%I', t || '_select_staff', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.is_staff())', t || '_select_staff', t);
  end loop;
end $$;
drop policy if exists brake_select_auth       on public.brake_tests;
drop policy if exists "Authenticated read brakes"      on public.brake_tests;
drop policy if exists dot_select_auth         on public.dot_inspections;
drop policy if exists "Authenticated read dots"        on public.dot_inspections;
drop policy if exists drivers_select_auth     on public.drivers;
drop policy if exists "Authenticated read drivers"     on public.drivers;
drop policy if exists maintenance_select_auth on public.maintenance_records;
drop policy if exists "Authenticated read maintenance" on public.maintenance_records;
drop policy if exists mileage_select_auth     on public.mileage_records;
drop policy if exists "Authenticated read mileage"     on public.mileage_records;
drop policy if exists tyre_select_auth        on public.tyre_records;
drop policy if exists "Authenticated read tyres"       on public.tyre_records;
drop policy if exists vehicles_select_auth    on public.vehicles;
drop policy if exists "Authenticated read vehicles"    on public.vehicles;
drop policy if exists insp_select_auth        on public.inspections;
drop policy if exists link_sends_select_auth  on public.link_sends;
drop policy if exists rsch_select_auth        on public.reminder_schedules;
drop policy if exists service_select_auth     on public.service_records;

-- Profiles: these two duplicated the is_admin() rules but read the role directly,
-- so a blocked admin could still edit profiles (and unblock themselves).
drop policy if exists "Admins can update profiles" on public.profiles;
drop policy if exists "Admins can delete profiles" on public.profiles;

-- ── 3. housekeeping ──────────────────────────────────────────────────────────
-- Called only by the server (service role) or the nightly cron job (postgres).
revoke all on function public.va_session_upsert(uuid, text, text, text, text, text, text, text, text, text, text, text, text, boolean, integer) from public, anon, authenticated;
revoke all on function public.va_session_mark_submitted(uuid, integer) from public, anon, authenticated;
revoke all on function public.va_retention_cleanup() from public, anon, authenticated;
revoke all on function public.rls_auto_enable() from public, anon, authenticated;
revoke execute on function public.get_users() from public, anon;
grant execute on function public.get_users() to authenticated;
-- is_admin() and get_my_role() stay callable by everyone: row rules evaluate them
-- for every visitor, and for a visitor who is not signed in they return false/null.
alter function public.cst_day(timestamptz) set search_path = public;
alter function public.apply_new_truck_exemption(text, date) set search_path = public;
