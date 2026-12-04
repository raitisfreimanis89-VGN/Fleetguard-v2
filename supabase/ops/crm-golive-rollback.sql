-- crm-golive-rollback.sql: undoes 024_crm_golive_access.sql. Run only if go-live must be reversed.
-- Puts back "admins + Ray's email" on leads/analytics, removes the CRM team's
-- read access to the Safety Log, and stops website intake into the CRM.
-- Keeps every CRM record (nothing is deleted). Pair with reverting the front-end
-- merge commit on GitHub (git revert <merge> && git push).

do $$
declare t text;
begin
  foreach t in array array['driver_leads','page_views','va_sessions','va_events','va_labels'] loop
    execute format('drop policy if exists %I on public.%I', t || '_select', t);
    execute format($p$create policy %I on public.%I for select to authenticated
                     using (is_admin() or (auth.jwt() ->> 'email') = 'reinox12@gmail.com')$p$, t || '_select', t);
  end loop;
end $$;
drop policy if exists va_section_select on public.va_section_exposure;
create policy va_section_select on public.va_section_exposure for select to authenticated
  using (is_admin() or (auth.jwt() ->> 'email') = 'reinox12@gmail.com');
drop policy if exists va_rollup_select on public.va_daily_rollup;
create policy va_rollup_select on public.va_daily_rollup for select to authenticated
  using (is_admin() or (auth.jwt() ->> 'email') = 'reinox12@gmail.com');

do $$
declare fn text; d text; d2 text;
begin
  foreach fn in array array['public.va_dashboard_v3(date,date)', 'public.va_export_range(date,date)'] loop
    d  := pg_get_functiondef(fn::regprocedure);
    d2 := replace(d, 'if not public.crm_can_read() then',
                  'if not (public.is_admin() or coalesce(auth.jwt() ->> ''email'', '''') = ''reinox12@gmail.com'') then');
    if d2 <> d then execute d2; end if;
  end loop;
end $$;

drop policy if exists safety_select_crm on public.safety_events;
drop policy if exists safety_files_read_crm on storage.objects;

update public.crm_settings set intake_mode = 'off', updated_at = now() where id = 1;
