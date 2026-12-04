-- crm-phase5-rollback.sql: switches Phase 5 (inactive outreach + Meta feedback) off
-- and takes its database hooks out of the Phase 2-4 workflow. Run only if Phase 5
-- must be reversed. Rehearsed 2026-12-04 in a transaction that cancelled itself.
--
-- Keeps every record: outreach log, consent evidence, Meta events, emails and the
-- fbc/fbp columns stay (driver-apply v7 keeps writing fbc/fbp; that is harmless).
-- Pair with reverting the front-end commit on GitHub (git revert 84cedf6 && push).
-- Undo this file by re-applying 027_crm_phase5.sql's triggers and functions.

-- 1. Nothing can be scheduled, sent or simulated.
update public.crm_settings set outreach_mode = 'off', meta_mode = 'off', updated_at = now() where id = 1;

-- 2. Remove the Phase 5 triggers from the shared tables.
drop trigger if exists crm_outreach_reply        on public.crm_replies;
drop trigger if exists crm_outreach_attempt      on public.crm_attempts;
drop trigger if exists crm_outreach_new_attempt  on public.crm_attempts;
drop trigger if exists crm_meta_wants            on public.crm_attempts;
drop trigger if exists crm_outreach_driver       on public.crm_drivers;
drop trigger if exists crm_meta_instant_lead     on public.crm_applications;

-- 3. The scheduled job and website intake go back to their Phase 4 versions.
create or replace function public.crm_run_jobs() returns jsonb
language plpgsql security definer set search_path = public as $$
declare a record; n_docs int; n_test int; n_free int := 0; b_docs int; b_test int;
begin
  select count(*) filter (where kind = 'docs'), count(*) filter (where kind = 'test_result') into b_docs, b_test from public.crm_tasks;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'docs_requested' loop perform public.crm_add_docs_task(a.id); end loop;
  for a in select id from public.crm_attempts where status = 'open' and milestone = 'dt_completed' and test_done_at is not null loop perform public.crm_add_test_task(a.id); end loop;
  select count(*) filter (where kind = 'docs') - b_docs, count(*) filter (where kind = 'test_result') - b_test into n_docs, n_test from public.crm_tasks;
  for a in
    update public.crm_attempts set is_free = true, free_at = return_at, free_why = 'Day ' || (select return_days from public.crm_settings where id = 1) || ' — no reply'
     where status = 'inactive' and not is_free and claimed_by is null and free_at is null and return_at is not null and return_at <= now()
     returning id
  loop
    perform public.crm_log(a.id, 'free', 'Released to the free-lead queue (day 30)', 'System');
    n_free := n_free + 1;
  end loop;
  return jsonb_build_object('docs_tasks_created', n_docs, 'test_tasks_created', n_test, 'released_day30', n_free,
                            'swept_leads', public.crm_intake_sweep(), 'at', now());
end $$;
revoke all on function public.crm_run_jobs() from public, anon, authenticated;

create or replace function public.crm_intake_from_lead(p_lead uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare l public.driver_leads; s public.crm_settings;
begin
  select * into s from public.crm_settings where id = 1;
  if s.test_fail_intake then raise exception 'simulated CRM write failure (test switch on)'; end if;
  if exists (select 1 from public.crm_applications where lead_id = p_lead) then return null; end if;
  select * into l from public.driver_leads where id = p_lead;
  if not found then return null; end if;
  return public.crm_create_application(
    l.full_name, l.phone, public.crm_map_source(l.source), nullif(concat_ws(' / ', l.source, l.utm_source), ''),
    'form', public.crm_pick_owner(l.recruiter), l.id, l.recruiter, l.program, null, 'unknown',
    coalesce(l.consent, false), coalesce(l.test, false), l.created_at, 'System', null);
end $$;
revoke all on function public.crm_intake_from_lead(uuid) from public, anon, authenticated;

-- 4. Check: should list no Phase 5 triggers and both modes off.
select (select count(*) from pg_trigger where not tgisinternal and tgname in
          ('crm_outreach_reply','crm_outreach_attempt','crm_outreach_new_attempt','crm_meta_wants','crm_outreach_driver','crm_meta_instant_lead')) as phase5_triggers_left,
       (select outreach_mode || '/' || meta_mode from public.crm_settings where id = 1) as modes;
