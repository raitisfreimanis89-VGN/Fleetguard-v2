-- 031_crm_added_by.sql: show which account added a manual lead.
-- Every application already records created_by (the account that entered it).
-- Recruiters have names in crm_team, but every admin was shown as "Admin", so a
-- lead added by one admin looked the same as a lead added by another. Now:
--   * crm_staff_names holds the CRM display name of accounts that are not
--     recruiters (admins). The names are set in the database, not in this
--     public file. CRM users can read it; nobody can write it from the app.
--   * crm_user_name(uid) resolves any account to its CRM name (recruiter name,
--     else staff name, else "Admin" for an admin).
--   * crm_actor_name() uses the staff name, so history shows who acted.
--   * crm_unclaimed() also returns added_by, for the recruiter pop-up.

create table if not exists public.crm_staff_names (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (length(btrim(display_name)) between 1 and 40),
  updated_at   timestamptz not null default now()
);
alter table public.crm_staff_names enable row level security;
drop policy if exists crm_staff_names_read on public.crm_staff_names;
create policy crm_staff_names_read on public.crm_staff_names
  for select to authenticated using (public.crm_can_read());
revoke all on public.crm_staff_names from public, anon, authenticated;
grant select on public.crm_staff_names to authenticated;

create or replace function public.crm_user_name(p_user uuid) returns text
language sql stable security definer set search_path = public as $$
  select case when p_user is null then null else coalesce(
    (select display_name from public.crm_team where user_id = p_user),
    (select display_name from public.crm_staff_names where user_id = p_user),
    (select 'Admin'::text from public.profiles where id = p_user and role = 'admin')) end
$$;
revoke all on function public.crm_user_name(uuid) from public, anon, authenticated;

create or replace function public.crm_actor_name() returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select display_name from public.crm_team where user_id = auth.uid() and active),
    case when public.is_admin() then
      coalesce((select display_name from public.crm_staff_names where user_id = auth.uid()), 'Admin') end,
    'System')
$$;

create or replace function public.crm_unclaimed() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.crm_require();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'attempt_id', a.id, 'driver_id', d.id, 'name', d.full_name, 'source', ap.source, 'intake', ap.intake,
             'ref', ap.ref, 'received_at', ap.received_at, 'is_test', a.is_test,
             'added_by', case when ap.intake = 'form' then null else public.crm_user_name(ap.created_by) end)
           order by ap.received_at desc)
      from public.crm_attempts a
      join public.crm_applications ap on ap.id = a.application_id
      join public.crm_drivers d on d.id = a.driver_id
     where a.status = 'open' and a.owner_id is null), '[]'::jsonb);
end $$;
revoke all on function public.crm_unclaimed() from public, anon;
grant execute on function public.crm_unclaimed() to authenticated;
