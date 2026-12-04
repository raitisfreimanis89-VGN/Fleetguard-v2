DO $t$
declare
  ok int := 0; bad int := 0; r text := '';
  u_carl uuid; u_ray uuid; u_admin uuid; u_disp uuid;
  j jsonb; a1 uuid; a2 uuid; a3 uuid; a6 uuid; d6 uuid; att uuid; x record; cnt int; due timestamptz; i int;
  reasons text[] := array['changed_mind','stopped_responding','other_offer','lease_later'];
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select user_id into u_ray  from crm_team where display_name = 'Ray';
  select id into u_admin from profiles where role = 'admin' limit 1;
  select id into u_disp from profiles where role = 'dispatcher' and id not in (select user_id from crm_team) limit 1;

  -- everything below runs as Carl unless switched
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  -- ── P1: full path, no skipping, approvals need confirmation, orientation is final
  j := crm_add_manual_lead('P1 Driver', '5550111001', 'Indeed'); a1 := (j->>'attempt_id')::uuid;
  perform crm_log_call(a1, 'answered', null, 4, 'yes', 'proceed_docs');
  perform crm_docs_received(a1);
  begin perform crm_advance(a1, 'ch_pending'); bad := bad + 1; r := r || 'FAIL P1a skip allowed; '; exception when others then ok := ok + 1; end;
  begin perform crm_mvr_decision(a1, true, false); bad := bad + 1; r := r || 'FAIL P1b no confirm; '; exception when others then ok := ok + 1; end;
  perform crm_mvr_decision(a1, true, true, 4, 'yes');
  perform crm_advance(a1, 'ch_pending');
  begin perform crm_advance(a1, 'ch_cleared'); bad := bad + 1; r := r || 'FAIL P1c ch no confirm; '; exception when others then ok := ok + 1; end;
  perform crm_advance(a1, 'ch_cleared', true);
  perform crm_advance(a1, 'dt_scheduled', false, now() + interval '1 day');
  perform crm_advance(a1, 'dt_completed', false, now() - interval '1 hour');
  perform crm_advance(a1, 'dt_cleared', true);
  perform crm_advance(a1, 'orientation', false, now() + interval '3 days');
  begin perform crm_advance(a1, 'orientation', false, now() + interval '4 days'); bad := bad + 1; r := r || 'FAIL P1d beyond final; '; exception when others then ok := ok + 1; end;
  select * into x from crm_attempts where id = a1;
  if x.milestone = 'orientation' and x.qualified_by = 'Carl' and x.appt_at > now() and x.status = 'open'
     and (select count(*) from crm_attempt_milestones where attempt_id = a1) = 11
     and not exists (select 1 from crm_tasks where attempt_id = a1 and status = 'open') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P1e final state ' || x.milestone || '; '; end if;

  -- ── P2: scheduled-only never starts the timer; completion starts one 48 h check; clearance resolves it
  j := crm_add_manual_lead('P2 Driver', '5550111002', 'Meta'); a2 := (j->>'attempt_id')::uuid;
  perform crm_log_call(a2, 'answered', null, 3, 'yes', 'proceed_docs');
  perform crm_docs_received(a2);
  perform crm_mvr_decision(a2, true, true);
  perform crm_advance(a2, 'ch_pending'); perform crm_advance(a2, 'ch_cleared', true);
  perform crm_advance(a2, 'dt_scheduled', false, now() + interval '2 hours');
  execute 'reset role'; perform crm_run_jobs(); perform crm_run_jobs(); execute 'set local role authenticated';
  if not exists (select 1 from crm_tasks where attempt_id = a2 and kind = 'test_result') then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL P2a timer on schedule; '; end if;
  perform crm_advance(a2, 'dt_completed', false, now() - interval '47 hours');
  execute 'reset role'; perform crm_run_jobs(); perform crm_run_jobs(); execute 'set local role authenticated';
  select count(*), min(due_at) into cnt, due from crm_tasks where attempt_id = a2 and kind = 'test_result';
  if cnt = 1 and due between now() + interval '59 minutes' and now() + interval '61 minutes' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P2b test tasks=' || cnt || ' due=' || coalesce(due::text, '-') || '; '; end if;
  perform crm_advance(a2, 'dt_cleared', true);
  if (select status from crm_tasks where attempt_id = a2 and kind = 'test_result') = 'done' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL P2c not resolved; '; end if;

  -- ── P3: transfer with a promised callback: Ray owns it, same due time, history kept
  j := crm_add_manual_lead('P3 Driver', '5550111003', 'Craigslist'); a3 := (j->>'attempt_id')::uuid;
  perform crm_log_call(a3, 'callback', now() + interval '5 hours');
  select due_at into due from crm_tasks where attempt_id = a3 and kind = 'callback';
  perform crm_transfer(a3, 'Ray', 'Ray speaks Spanish');
  begin perform crm_transfer(a3, 'Ray'); bad := bad + 1; r := r || 'FAIL P3a same owner; '; exception when others then ok := ok + 1; end;
  if (select owner_id from crm_attempts where id = a3) = u_ray
     and (select owner_id from crm_tasks where attempt_id = a3 and kind = 'callback') = u_ray
     and (select due_at from crm_tasks where attempt_id = a3 and kind = 'callback') = due
     and exists (select 1 from crm_activities where attempt_id = a3 and kind = 'transfer' and body like 'Transferred from Carl to Ray%' and actor_name = 'Carl')
     and exists (select 1 from crm_activities where attempt_id = a3 and kind = 'call' and actor_name = 'Carl') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P3b transfer; '; end if;

  -- ── P4: the four recoverable reasons → inactive, return in 30 days, fields kept
  for i in 1..4 loop
    j := crm_add_manual_lead('P4 Driver ' || i, '555011100' || (3 + i), 'Indeed'); att := (j->>'attempt_id')::uuid;
    perform crm_log_call(att, 'answered', null, 2, 'yes', 'proceed');
    perform crm_end_attempt(att, reasons[i], case when i = 2 then 'Unknown' else 'Driver' end, 'p4');
  end loop;
  if (select count(*) from crm_attempts a join crm_drivers d on d.id = a.driver_id
       where d.full_name like 'P4 Driver %' and a.status = 'inactive' and a.exit_milestone = 'first_conv'
         and a.exit_recorded_by = 'Carl' and a.exit_decided_by in ('Driver','Unknown') and a.exit_owner_id = u_carl
         and a.return_at between now() + interval '29 days 23 hours' and now() + interval '30 days 1 hour') = 4 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P4; '; end if;
  begin perform crm_end_attempt((select a.id from crm_attempts a join crm_drivers d on d.id = a.driver_id where d.full_name = 'P4 Driver 1'), 'changed_mind', 'Driver'); bad := bad + 1; r := r || 'FAIL P4b end twice; '; exception when others then ok := ok + 1; end;

  -- ── P5: day 30 releases exactly one, once (clock moved by back-dating return_at)
  execute 'reset role';
  select a.id into att from crm_attempts a join crm_drivers d on d.id = a.driver_id where d.full_name = 'P4 Driver 1';
  perform crm_run_jobs();
  if not (select is_free from crm_attempts where id = att) then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL P5a free early; '; end if;
  update crm_attempts set return_at = now() - interval '1 minute' where id = att;
  perform crm_run_jobs(); perform crm_run_jobs(); perform crm_run_jobs();
  if (select is_free from crm_attempts where id = att) and (select count(*) from crm_activities where attempt_id = att and kind = 'free') = 1
     and (select count(*) from crm_attempts where is_free) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P5b; '; end if;

  -- ── P6: a reply on day 10 frees at once; replays change nothing; one claim wins
  select a.id, a.driver_id into a6, d6 from crm_attempts a join crm_drivers d on d.id = a.driver_id where d.full_name = 'P4 Driver 2';
  update crm_attempts set exit_at = now() - interval '10 days', return_at = now() + interval '20 days' where id = a6;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform crm_record_reply(a6, 'Ready to talk about the lease', 'sms-reply-77');
  j := crm_record_reply(a6, 'Ready to talk about the lease', 'sms-reply-77');
  if (j->>'replay')::bool and (select is_free from crm_attempts where id = a6) then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL P6a reply/replay; '; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  j := crm_claim(a6);
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  begin perform crm_claim(a6); bad := bad + 1; r := r || 'FAIL P6b second claim won; ';
  exception when others then if sqlerrm like 'Already claimed by Carl%' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL P6b msg ' || sqlerrm || '; '; end if; end;
  j := crm_record_reply(a6, 'Ready to talk about the lease', 'sms-reply-77');
  if (select count(*) from crm_attempts where driver_id = d6) = 2
     and (select claimed_by || '/' || status || '/' || exit_reason || '/' || is_free from crm_attempts where id = a6) = 'Carl/inactive/stopped_responding/false'
     and (select owner_id || '/' || status || '/' || milestone || '/' || n from crm_attempts where driver_id = d6 and n = 2) = u_carl || '/open/app_received/2'
     and (j->>'replay')::bool then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P6c after claim; '; end if;

  -- ── P7: VGN closures stay closed: no outreach state, no release, replies do not free them
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  j := crm_add_manual_lead('P7 Driver A', '5550111011', 'Direct'); att := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(att, 'not_qualify', 'Driver');
  j := crm_add_manual_lead('P7 Driver B', '5550111012', 'Direct'); a2 := (j->>'attempt_id')::uuid;
  perform crm_log_call(a2, 'answered', null, 5, 'yes', 'proceed_docs'); perform crm_docs_received(a2);
  perform crm_mvr_decision(a2, false, true, null, null, 'two majors');
  perform crm_record_reply(att, 'hello again', 'p7-reply');
  execute 'reset role';
  update crm_attempts set exit_at = now() - interval '40 days' where id in (att, a2);
  perform crm_run_jobs();
  if (select count(*) from crm_attempts where id in (att, a2) and status = 'closed' and exit_decided_by = 'VGN' and not is_free and return_at is null) = 2
     and (select exit_reason from crm_attempts where id = a2) = 'mvr_declined' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL P7; '; end if;

  -- ── access: an ordinary dispatcher cannot use any Phase 3 action
  perform set_config('request.jwt.claims', json_build_object('sub', u_disp, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin perform crm_claim(a6); bad := bad + 1; r := r || 'FAIL access claim; '; exception when insufficient_privilege then ok := ok + 1; end;
  begin perform crm_transfer(a3, 'Carl'); bad := bad + 1; r := r || 'FAIL access transfer; '; exception when insufficient_privilege then ok := ok + 1; end;
  execute 'reset role';
  if not has_function_privilege('anon', 'public.crm_claim(uuid,text)', 'EXECUTE')
     and not has_function_privilege('authenticated', 'public.crm_end_internal(uuid,text,text,text,text)', 'EXECUTE') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL grants; '; end if;

  raise exception 'PHASE 3 RULE TEST (rolled back): % passed, % failed. %', ok, bad, r;
end $t$;
