-- Rehearses supabase/ops/crm-phase5-rollback.sql statement for statement, then
-- checks that the Phase 2-4 workflow still works and Phase 5 is inert. The whole
-- transaction cancels itself at the end. Result 2026-12-04: ok=5 bad=0.
DO $t$
declare ok int := 0; bad int := 0; r text := ''; u_carl uuid; j jsonb; a uuid; a2 uuid; lid uuid; m0 int; o0 int;
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select count(*) into m0 from crm_meta_events; select count(*) into o0 from crm_outreach_messages;
  -- ===== the rollback script =====
  update public.crm_settings set outreach_mode = 'off', meta_mode = 'off', updated_at = now() where id = 1;
  drop trigger if exists crm_outreach_reply        on public.crm_replies;
  drop trigger if exists crm_outreach_attempt      on public.crm_attempts;
  drop trigger if exists crm_outreach_new_attempt  on public.crm_attempts;
  drop trigger if exists crm_meta_wants            on public.crm_attempts;
  drop trigger if exists crm_outreach_driver       on public.crm_drivers;
  drop trigger if exists crm_meta_instant_lead     on public.crm_applications;
  execute $r$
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
$r$;
  revoke all on function public.crm_run_jobs() from public, anon, authenticated;
  execute $r$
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
$r$;
  revoke all on function public.crm_intake_from_lead(uuid) from public, anon, authenticated;
  -- ===== checks =====
  if (select count(*) from pg_trigger where not tgisinternal and tgname in
       ('crm_outreach_reply','crm_outreach_attempt','crm_outreach_new_attempt','crm_meta_wants','crm_outreach_driver','crm_meta_instant_lead')) = 0
     and (select outreach_mode || '/' || meta_mode from crm_settings where id = 1) = 'off/off' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL triggers/modes; '; end if;
  insert into driver_leads (full_name, phone, consent, source) values ('Rollback Web', '+15550135001', true, 'indeed') returning id into lid;
  if (select count(*) from crm_applications where lead_id = lid) = 1 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL intake; '; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Rollback Phone', '5550135002', 'Meta', null, '555000111', true); a := (j->>'attempt_id')::uuid;
  perform crm_log_call(a, 'answered', null, 4, 'yes', 'proceed_docs');
  perform crm_end_attempt(a, 'stopped_responding', 'Driver');
  perform crm_record_reply(a, 'back');
  j := crm_claim(a); a2 := (j->>'attempt_id')::uuid;
  begin perform crm_outreach_simulate(a, 'stop'); bad := bad + 1; r := r || 'FAIL simulate while off; '; exception when others then ok := ok + 1; end;
  begin perform crm_meta_send_test('x'); bad := bad + 1; r := r || 'FAIL meta send while off; '; exception when others then ok := ok + 1; end;
  execute 'reset role';
  j := crm_run_jobs();
  if not (j ? 'outreach_enrolled') and (select count(*) from crm_meta_events) = m0 and (select count(*) from crm_outreach_messages) = o0
     and (select status || '/' || n from crm_attempts where id = a2) = 'open/2' and (select wants_at is not null from crm_attempts where id = a) then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL inert check; '; end if;
  raise exception 'ROLLBACK REHEARSAL (cancelled): ok=% bad=% %', ok, bad, r;
end $t$;
