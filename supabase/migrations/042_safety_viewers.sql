-- 042_safety_viewers.sql: let a named dispatcher read the Safety Log.
--
-- The log was for admins (019) and the recruiting team (024). A person listed in
-- safety_viewers may read it too: entries, clips and files, nothing else. They
-- cannot add, change, close or delete, and the Samsara alerts, Weekly coaching and
-- Progress stay with the admins.
-- Drug / alcohol entries and their files are never shown to them (49 CFR 382.405),
-- the same rule as the ranking on Reports (022).
-- Who is on the list is data, added by hand, and not part of this public repo.

create table if not exists public.safety_viewers (
  user_id  uuid primary key references public.profiles(id) on delete cascade,
  active   boolean not null default true,
  added_at timestamptz not null default now()
);
alter table public.safety_viewers enable row level security;
revoke all on public.safety_viewers from anon, authenticated;
grant select, insert, update, delete on public.safety_viewers to authenticated;
drop policy if exists safety_viewers_admin on public.safety_viewers;
create policy safety_viewers_admin on public.safety_viewers for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

create or replace function public.is_safety_viewer() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.safety_viewers s join public.profiles p on p.id = s.user_id
    where s.user_id = (select auth.uid()) and s.active and p.banned_at is null);
$$;
revoke all on function public.is_safety_viewer() from public, anon;
grant execute on function public.is_safety_viewer() to authenticated;

drop policy if exists safety_select_viewer on public.safety_events;
create policy safety_select_viewer on public.safety_events for select to authenticated
  using (public.is_safety_viewer() and event_type !~* 'drug|alcohol');

-- A file opens only when it belongs to an entry this person may read.
drop policy if exists safety_files_read_viewer on storage.objects;
create policy safety_files_read_viewer on storage.objects for select to authenticated
  using (bucket_id = 'safety-files' and public.is_safety_viewer() and exists (
    select 1 from public.safety_events e
    where e.attachment_path = objects.name and e.event_type !~* 'drug|alcohol'));
