-- 024_crm_golive_access.sql: CRM GO-LIVE. **NOT APPLIED. Run only on VGN's go-ahead**,
-- together with: deploying driver-apply (submission key), pushing the front end
-- (index.html, js/app.js, js/crm.js, v2/css/v2-crm.css, vgn/), and removing test rows.
--
-- 1. Recruiting data opens to the CRM team (admins + crm_team: Carl, Ray) instead of
--    "admins + one hard-coded email". Ray keeps access through crm_team; Carl gains it.
-- 2. Safety Log becomes READABLE (only) by the CRM team; writes stay admin-only.
-- 3. Website intake files every new lead into the CRM; test mode ends.

-- 1. Driver Leads + analytics: same readers as the CRM.
do $$
declare t text;
begin
  foreach t in array array['driver_leads','page_views','va_sessions','va_events','va_labels','va_section_exposure','va_daily_rollup'] loop
    execute format('drop policy if exists %I on public.%I', t || '_select', t);
  end loop;
end $$;
drop policy if exists va_rollup_select  on public.va_daily_rollup;
drop policy if exists va_section_select on public.va_section_exposure;
create policy driver_leads_select on public.driver_leads        for select to authenticated using (public.crm_can_read());
create policy page_views_select   on public.page_views          for select to authenticated using (public.crm_can_read());
create policy va_sessions_select  on public.va_sessions         for select to authenticated using (public.crm_can_read());
create policy va_events_select    on public.va_events           for select to authenticated using (public.crm_can_read());
create policy va_labels_select    on public.va_labels           for select to authenticated using (public.crm_can_read());
create policy va_section_select   on public.va_section_exposure for select to authenticated using (public.crm_can_read());
create policy va_rollup_select    on public.va_daily_rollup     for select to authenticated using (public.crm_can_read());

-- The two analytics functions got a caller check on 2026-12-04 (va_rpc_caller_check):
-- widen it from "admin or Ray's email" to the CRM team, body otherwise unchanged.
do $$
declare fn text; d text; d2 text;
begin
  foreach fn in array array['public.va_dashboard_v3(date,date)', 'public.va_export_range(date,date)'] loop
    d  := pg_get_functiondef(fn::regprocedure);
    d2 := replace(d, '(public.is_admin() or coalesce(auth.jwt() ->> ''email'', '''') = ''reinox12@gmail.com'')', 'public.crm_can_read()');
    if d2 = d then raise exception 'caller check not found in %', fn; end if;
    execute d2;
  end loop;
end $$;

-- 2. Safety Log: read-only for the CRM team (admin policies for writes are untouched).
create policy safety_select_crm on public.safety_events for select to authenticated using (public.crm_can_read());
create policy safety_files_read_crm on storage.objects for select to authenticated
  using (bucket_id = 'safety-files' and public.crm_can_read());

-- 3. Intake: all new website leads from now on; new manual records are real.
update public.crm_settings set intake_mode = 'all', intake_since = now(), test_mode = false, updated_at = now() where id = 1;
