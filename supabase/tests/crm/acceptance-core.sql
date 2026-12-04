DO $t$
declare
  ok int := 0; bad int := 0; r text := '';
  u_carl uuid; u_ray uuid; u_admin uuid; u_disp uuid;
  j jsonb; k1 uuid := gen_random_uuid(); k2 uuid := gen_random_uuid(); k3 uuid := gen_random_uuid();
  l1 uuid; l2 uuid; l3 uuid; a1 uuid; a4 uuid; d4 uuid; aA uuid; aB uuid; aC uuid; aD uuid; aE uuid; aB2 uuid;
  n int; x record; c1 timestamptz; v_day date; v_from date; v_to date; sh interval := interval '14 days';
  atts uuid[]; apps uuid[]; rw jsonb; tz text := 'America/Chicago';
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select user_id into u_ray  from crm_team where display_name = 'Ray';
  select id into u_admin from profiles where role = 'admin' limit 1;
  select id into u_disp from profiles where role = 'dispatcher' and id not in (select user_id from crm_team) limit 1;
  update crm_settings set test_mode = false, intake_mode = 'all', test_fail_intake = false where id = 1;

  -- ── Demo 2 · website submission (Indeed) becomes one shared card
  insert into driver_leads (full_name, phone, consent, source, utm_source, recruiter, program, submission_key)
    values ('Acc Website Indeed', '+15550133001', true, 'indeed', 'indeed', 'Either', 'Rental', k1) returning id into l1;
  select a.* into x from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = l1;
  a1 := x.id;
  if (select count(*) from crm_applications where lead_id = l1) = 1 and x.milestone = 'app_received' and x.owner_id = u_ray
     and (select intake || '|' || source from crm_applications where lead_id = l1) = 'form|Indeed' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D2a intake; '; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  n := (select count(*) from crm_attempts where id = a1) + (select count(*) from driver_leads where id = l1);
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  n := n + (select count(*) from crm_attempts where id = a1) + (select count(*) from driver_leads where id = l1);
  execute 'reset role';
  if n = 4 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL D2b Carl/Ray see card+lead n=' || n || '; '; end if;

  -- ── Demo 3 · replay the same submission key; failed CRM write recovers
  begin insert into driver_leads (full_name, phone, consent, source, submission_key) values ('Acc Website Indeed', '+15550133001', true, 'indeed', k1);
    bad := bad + 1; r := r || 'FAIL D3a replay inserted; ';
  exception when unique_violation then ok := ok + 1; end;
  if (select count(*) from crm_applications ap join driver_leads l on l.id = ap.lead_id where l.submission_key = k1) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D3b replay app count; '; end if;
  update crm_settings set test_fail_intake = true where id = 1;
  insert into driver_leads (full_name, phone, consent, source, submission_key) values ('Acc Failed Write', '+15550133002', true, 'craigslist', k2) returning id into l2;
  if not exists (select 1 from crm_applications where lead_id = l2) and exists (select 1 from crm_intake_errors where lead_id = l2 and resolved_at is null)
     and (select count(*) from driver_leads where id = l2) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D3c failure not captured; '; end if;
  update crm_settings set test_fail_intake = false where id = 1;
  perform crm_intake_sweep(); perform crm_intake_sweep();
  if (select count(*) from crm_applications where lead_id = l2) = 1 and not exists (select 1 from crm_intake_errors where lead_id = l2 and resolved_at is null)
     and (select submission_key from driver_leads where id = l2) = k2 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D3d recovery; '; end if;

  -- ── Demo 4 · Carl enters a phone/Craigslist lead; Ray sees it; no answer keeps it open; callback in owner's queue
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Acc Phone Craigslist', '5550133004', 'Craigslist'); a4 := (j->>'attempt_id')::uuid; d4 := (j->>'driver_id')::uuid;
  perform crm_log_call(a4, 'no_answer');
  perform crm_log_call(a4, 'callback', now() + interval '1 day');
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from crm_tasks where attempt_id = a4 and kind = 'callback' and status = 'open' and owner_id = u_carl;
  if n = 1 and (select status from crm_attempts where id = a4) = 'open' and (select owner_id from crm_attempts where id = a4) = u_carl
     and (select count(*) from crm_activities where attempt_id = a4 and body like 'No answer%') = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D4 Ray view of Carl callback n=' || n || '; '; end if;
  execute 'reset role';

  -- ── Demo 5 · answered + documents requested; one next-day follow-up; receipt resolves it (recorded by Ray)
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform crm_log_call(a4, 'answered', null, 4, 'yes', 'proceed_docs');
  execute 'reset role';
  perform crm_run_jobs(); perform crm_run_jobs(); perform crm_run_jobs();
  select count(*), min(due_at) into n, c1 from crm_tasks where attempt_id = a4 and kind = 'docs';
  if n = 1 and c1 = ((date_trunc('day', now() at time zone tz) + interval '1 day 9 hours') at time zone tz)
     and (select count(*) from crm_tasks where attempt_id = a4 and kind = 'docs' and due_at <= c1 + interval '1 minute') = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D5a docs tasks=' || n || ' due=' || coalesce(c1::text, '-') || '; '; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform crm_docs_received(a4);
  execute 'reset role';
  if (select status from crm_tasks where attempt_id = a4 and kind = 'docs') = 'done' and (select milestone from crm_attempts where id = a4) = 'mvr_review'
     and (select by_name from crm_attempt_milestones where attempt_id = a4 and milestone = 'mvr_review') = 'Ray' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL D5b receipt; '; end if;

  -- ── Demo 6 · unauthorized session gets nothing and changes nothing
  perform set_config('request.jwt.claims', json_build_object('sub', u_disp, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  n := (select count(*) from crm_attempts) + (select count(*) from crm_drivers) + (select count(*) from crm_applications)
     + (select count(*) from crm_tasks) + (select count(*) from crm_activities) + (select count(*) from driver_leads);
  if n = 0 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL D6a dispatcher sees ' || n || '; '; end if;
  begin perform crm_log_call(a4, 'no_answer'); bad := bad + 1; r := r || 'FAIL D6b dispatcher RPC; '; exception when others then ok := ok + 1; end;
  begin update crm_attempts set owner_id = u_disp where id = a4; exception when others then null; end;
  begin perform crm_add_manual_lead('Intruder', '5550133099', 'Other'); bad := bad + 1; r := r || 'FAIL D6c dispatcher add; '; exception when others then ok := ok + 1; end;
  execute 'reset role';
  if (select owner_id from crm_attempts where id = a4) = u_carl then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL D6d direct update changed owner; '; end if;
  begin
    execute 'set local role anon';
    n := (select count(*) from crm_attempts);
    if n = 0 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL D6e anon read ' || n || '; '; end if;
  exception when others then ok := ok + 1; end;
  execute 'reset role';

  -- ── P9 · genuine new application from the same driver; shared phone flagged, never merged
  insert into driver_leads (full_name, phone, consent, source, utm_source, submission_key)
    values ('Acc Website Indeed', '+15550133001', true, 'facebook', 'fb', k3) returning id into l3;
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Acc Different Person', '5550133001', 'Referral');
  execute 'reset role';
  select count(*) into n from crm_drivers where phone = '+15550133001';
  if n = 3 and (select count(distinct id) from crm_applications where driver_id in (select id from crm_drivers where phone = '+15550133001')) = 3
     and (select source from crm_applications where lead_id = l3) = 'Meta' and (select source from crm_applications where lead_id = l1) = 'Indeed'
     and (select count(*) from crm_drivers where phone = '+15550133001' and review_with is not null) = 2
     and (select count(*) from crm_activities a join crm_drivers d on d.id = a.driver_id where d.phone = '+15550133001' and a.kind = 'flag') = 2 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P9 identity drivers=' || n || '; '; end if;

  -- ── Report fixture: A, B (Indeed), C (Meta), D (Craigslist), same week, then shifted 14 days back
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Fixture A', '5550134001', 'Indeed', 'Carl'); aA := (j->>'attempt_id')::uuid;
  j := crm_add_manual_lead('Fixture B', '5550134002', 'Indeed', 'Carl'); aB := (j->>'attempt_id')::uuid;
  j := crm_add_manual_lead('Fixture C', '5550134003', 'Meta', 'Ray');   aC := (j->>'attempt_id')::uuid;
  j := crm_add_manual_lead('Fixture D', '5550134004', 'Craigslist', 'Carl'); aD := (j->>'attempt_id')::uuid;
  perform crm_log_call(aA, 'answered', null, 5, 'yes', 'proceed_docs');
  perform crm_docs_received(aA);
  perform crm_mvr_decision(aA, true, true, 5, 'yes');
  perform crm_advance(aA, 'ch_pending'); perform crm_advance(aA, 'ch_cleared', true);
  perform crm_advance(aA, 'dt_scheduled', false, now() - interval '3 hours');
  perform crm_advance(aA, 'dt_completed', false, now() - interval '2 hours');
  perform crm_advance(aA, 'dt_cleared', true);
  perform crm_advance(aA, 'orientation', false, now() + interval '2 days');
  perform crm_log_call(aB, 'answered', null, 3, 'yes', 'proceed_docs');
  perform crm_end_attempt(aB, 'other_offer', 'Driver');
  perform crm_log_call(aD, 'answered', null, 2, 'unsure', 'proceed_docs');
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform crm_log_call(aC, 'answered', null, 6, 'unsure', 'note');
  perform crm_end_attempt(aC, 'lease_later', 'Driver');
  execute 'reset role';
  atts := array[aA, aB, aC, aD];
  select array_agg(application_id) into apps from crm_attempts where id = any(atts);
  update crm_applications set received_at = received_at - sh where id = any(apps);
  update crm_attempts set milestone_at = milestone_at - sh, wants_at = wants_at - sh, qualified_at = qualified_at - sh, appt_at = appt_at - sh,
         test_scheduled_at = test_scheduled_at - sh, test_done_at = test_done_at - sh, exit_at = exit_at - sh, return_at = return_at - sh,
         created_at = created_at - sh where id = any(atts);
  update crm_attempt_milestones set at = at - sh where attempt_id = any(atts);
  update crm_tasks set due_at = due_at - sh, created_at = created_at - sh where attempt_id = any(atts);
  update crm_activities set at = at - sh where attempt_id = any(atts);
  v_day := ((now() - sh) at time zone tz)::date;
  v_from := v_day - (extract(isodow from v_day)::int - 1); v_to := v_from + 6;
  c1 := now();
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  -- weekly losses: 2 exits, documents requested 1 of 2, first conversation 1 of 2
  j := crm_report_losses(v_from, v_to);
  if (j->>'total')::int = 2
     and (select (e->>'count')::int from jsonb_array_elements(j->'by_stage') e where e->>'key' = 'docs_requested') = 1
     and (select e->'ids'->>0 from jsonb_array_elements(j->'by_stage') e where e->>'key' = 'docs_requested') = aB::text
     and (select (e->>'count')::int from jsonb_array_elements(j->'by_stage') e where e->>'key' = 'first_conv') = 1
     and (select e->'ids'->>0 from jsonb_array_elements(j->'by_stage') e where e->>'key' = 'first_conv') = aC::text
     and (select e->>'recorded_by' from jsonb_array_elements(j->'rows') e where e->>'attempt_id' = aB::text) = 'Carl'
     and (select e->>'recorded_by' from jsonb_array_elements(j->'rows') e where e->>'attempt_id' = aC::text) = 'Ray'
     and (select count(*) from jsonb_array_elements(j->'rows') e where e->>'decided_by' = 'Driver') = 2 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL R1 losses ' || (j->>'total') || '; '; end if;
  -- conversion at documents requested: entered 3, progressed 1, exited 1, waiting 1 (D); received 1 of 3
  j := crm_report_conversion(v_from, v_to, c1);
  select e into rw from jsonb_array_elements(j->'rows') e where e->>'key' = 'docs_requested';
  if (j->>'cohort')::int = 4 and (rw->>'entered')::int = 3 and (rw->>'progressed')::int = 1 and (rw->>'exited')::int = 1 and (rw->>'waiting')::int = 1
     and rw->'ids'->'waiting'->>0 = aD::text
     and (select (e->>'entered')::int from jsonb_array_elements(j->'rows') e where e->>'key' = 'mvr_review') = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL R2 conversion ' || coalesce(rw::text, '-') || '; '; end if;
  -- D is in current overdue documents
  j := crm_report_waiting();
  if (select e->'overdue_ids' @> to_jsonb(aD::text) from jsonb_array_elements(j->'by_milestone') e where e->>'key' = 'docs_requested') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL R3 D not overdue; '; end if;
  -- sources: Indeed 2 apps, 2 wants, 1 qualified, 1 orientation; Meta and Craigslist 1 app, 0 orientation
  j := crm_report_sources(v_from, v_to, null, c1);
  if (j->>'total')::int = 4
     and (select e->>'applications' || '/' || (e->>'wants') || '/' || (e->>'qualified') || '/' || (e->>'orientation') from jsonb_array_elements(j->'rows') e where e->>'key' = 'Indeed') = '2/2/1/1'
     and (select e->>'applications' || '/' || (e->>'orientation') from jsonb_array_elements(j->'rows') e where e->>'key' = 'Meta') = '1/0'
     and (select e->>'applications' || '/' || (e->>'orientation') from jsonb_array_elements(j->'rows') e where e->>'key' = 'Craigslist') = '1/0' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL R4 sources ' || j::text || '; '; end if;
  execute 'reset role';
  -- after the cutoff: B replies, Ray claims; the historical week is unchanged, B's new attempt is current
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform crm_record_reply(aB, 'Ready now');
  j := crm_claim(aB); aB2 := (j->>'attempt_id')::uuid;
  j := crm_report_losses(v_from, v_to);
  n := (j->>'total')::int;
  if n = 2 and (select e->>'now' from jsonb_array_elements(j->'rows') e where e->>'attempt_id' = aB::text) = 'returned'
     and (crm_report_sources(v_from, v_to, null, c1)->>'total')::int = 4
     and (select (e->>'entered')::int || '/' || (e->>'exited') from jsonb_array_elements(crm_report_conversion(v_from, v_to, c1)->'rows') e where e->>'key' = 'docs_requested') = '3/1'
     and (select count(*) from jsonb_array_elements(crm_report_waiting('Ray')->'rows') e where e->>'attempt_id' = aB2::text and (e->>'n')::int = 2) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL R5 after return losses=' || n || '; '; end if;
  execute 'reset role';

  -- ── M3 · screening without a pre-screen event creates zero Meta events; A has exactly its one
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Acc Screening Only', '5550133010', 'Indeed'); aE := (j->>'attempt_id')::uuid;
  perform crm_log_call(aE, 'answered', null, 5, 'yes', 'note', 'internal note');
  perform crm_request_docs(aE); perform crm_docs_received(aE); perform crm_mvr_decision(aE, true, true, 5, 'yes');
  perform crm_advance(aE, 'ch_pending'); perform crm_advance(aE, 'ch_cleared', true);
  execute 'reset role';
  if not exists (select 1 from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aE)
     and (select qualified_by from crm_attempts where id = aE) = 'Carl'
     and (select count(*) from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aA) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M3 screening created events; '; end if;

  raise exception 'RESULT ok=% bad=% %', ok, bad, r;
end $t$;
