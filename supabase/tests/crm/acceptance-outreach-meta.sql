DO $t$
declare
  ok int := 0; bad int := 0; r text := '';
  u_carl uuid; u_admin uuid; u_disp uuid;
  j jsonb; aA uuid; dA uuid; aB uuid; aC uuid; aD uuid; dD uuid; aE uuid; aF uuid; dF uuid; aG uuid; dG uuid; aH uuid; aN uuid;
  aI uuid; aM uuid; aQ uuid; aW uuid; aW2 uuid; aJ uuid; aJ2 uuid; aL uuid; lid uuid;
  n int; n0 int; x record; s text; pay jsonb; ev text;
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select id into u_admin from profiles where role = 'admin' limit 1;
  select id into u_disp from profiles where role = 'dispatcher' and id not in (select user_id from crm_team) limit 1;
  select count(*) into n0 from crm_meta_events;
  update crm_settings set outreach_mode = 'test', test_mode = true where id = 1;   -- manual leads become TEST records
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  -- ── O1 enrolment: only inactive + allowed channels; closed never; no consent never
  j := crm_add_manual_lead('Alpha Tester', '5550122001', 'Indeed', null, null, true); aA := (j->>'attempt_id')::uuid; dA := (j->>'driver_id')::uuid;
  perform crm_set_contact(dA, 'email', true, 'driver gave email on the phone', 'Alpha@Example.com');
  perform crm_end_attempt(aA, 'stopped_responding', 'Driver');
  j := crm_add_manual_lead('Bravo Tester', '5550122002', 'Indeed'); aB := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(aB, 'stopped_responding', 'Driver');
  j := crm_add_manual_lead('Charlie Tester', '5550122003', 'Indeed', null, null, true); aC := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(aC, 'not_qualify', 'VGN');
  j := crm_add_manual_lead('Delta Tester', '5550122004', 'Indeed', null, null, true); aD := (j->>'attempt_id')::uuid; dD := (j->>'driver_id')::uuid;
  perform crm_end_attempt(aD, 'stopped_responding', 'Driver');
  j := crm_add_manual_lead('Echo Tester', '5550122005', 'Indeed', null, null, true); aE := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(aE, 'lease_later', 'Driver');
  j := crm_add_manual_lead('Foxtrot Tester', '5550122006', 'Indeed', null, null, true); aF := (j->>'attempt_id')::uuid; dF := (j->>'driver_id')::uuid;
  perform crm_set_contact(dF, 'email', true, 'web form email box', 'fox@example.com');
  perform crm_end_attempt(aF, 'other_offer', 'Driver');
  j := crm_add_manual_lead('Golf Tester', '5550122007', 'Indeed', null, null, true); aG := (j->>'attempt_id')::uuid; dG := (j->>'driver_id')::uuid;
  perform crm_end_attempt(aG, 'stopped_responding', 'Driver');
  j := crm_add_manual_lead('Maximiliano-Alexander Hotel', '5550122008', 'Indeed', null, null, true); aH := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(aH, 'stopped_responding', 'Driver');
  j := crm_add_manual_lead('November Tester', '5550122009', 'Indeed', null, null, true); aN := (j->>'attempt_id')::uuid;
  perform crm_end_attempt(aN, 'stopped_responding', 'Driver');
  execute 'reset role'; perform crm_run_jobs(); perform crm_run_jobs();

  select count(*) filter (where channel = 'sms') as sms, count(*) filter (where channel = 'email') as em,
         count(*) filter (where status = 'scheduled' and due_at > now()) as fut into x from crm_outreach_messages where attempt_id = aA;
  if x.sms = 3 and x.em = 1 and x.fut = 4 and (select outreach_state from crm_attempts where id = aA) = 'enrolled'
     and (select email from crm_drivers where id = dA) = 'alpha@example.com' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O1a enrol sms=' || x.sms || ' em=' || x.em || '; '; end if;
  if not exists (select 1 from crm_outreach_messages where attempt_id in (aB, aC))
     and (select outreach_state from crm_attempts where id = aB) = 'not_eligible'
     and (select outreach_state from crm_attempts where id = aC) = 'excluded' and (select status from crm_attempts where id = aC) = 'closed' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O1b no-consent/closed enrolled; '; end if;

  -- ── O2 idempotency: re-enrolling (e.g. a race) never duplicates
  update crm_attempts set outreach_state = 'none' where id = aA;
  perform crm_run_jobs();
  if (select count(*) from crm_outreach_messages where attempt_id = aA) = 4 and (select outreach_state from crm_attempts where id = aA) = 'enrolled' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O2 duplicate/state; '; end if;

  -- ── O3 dispatch through the fake transport, once
  update crm_outreach_messages set due_at = now() - interval '1 minute' where attempt_id = aA and day = 1;
  perform crm_run_jobs(); perform crm_run_jobs();
  select * into x from crm_outreach_messages where attempt_id = aA and day = 1;
  if x.status = 'sent_test' and x.provider = 'fake' and x.provider_message_id = 'fake-' || x.id and length(x.body) <= 153
     and x.body like 'Hi Alpha, it''s Carl at VGN Trucking.%' and x.body like '%STOP to opt out.'
     and (select count(*) from crm_outreach_messages where attempt_id = aA and status = 'sent_test') = 1
     and (select count(*) from crm_activities where attempt_id = aA and kind = 'outreach' and body like '%TEST transport%') = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O3 dispatch ' || coalesce(x.status, '-') || ' len=' || coalesce(length(x.body), 0) || '; '; end if;
  if length(crm_outreach_body(aH, 'sms')) <= 153 and crm_outreach_body(aH, 'sms') like '%STOP to opt out.' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O3b long name len=' || length(crm_outreach_body(aH, 'sms')) || '; '; end if;

  -- ── O4 re-check right before dispatch catches a change no trigger saw (consent withdrawn)
  update crm_outreach_messages set due_at = now() - interval '1 minute' where attempt_id = aD and day = 1;
  update crm_drivers set sms_consent = false where id = dD;
  perform crm_run_jobs();
  select * into x from crm_outreach_messages where attempt_id = aD and day = 1;
  if x.status = 'suppressed' and x.reason = 'no text consent' and x.body is null then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL O4 ' || x.status || '; '; end if;

  -- ── O5 a reply stops the rest; the sent one stays as it was
  execute 'set local role authenticated';
  perform crm_record_reply(aA, 'Call me tomorrow');
  execute 'reset role';
  if (select count(*) from crm_outreach_messages where attempt_id = aA and status = 'suppressed' and reason = 'driver replied') = 3
     and (select count(*) from crm_outreach_messages where attempt_id = aA and status = 'sent_test') = 1
     and (select outreach_state from crm_attempts where id = aA) = 'stopped' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O5 reply; '; end if;

  -- ── O6 a claim stops the sequence
  update crm_attempts set is_free = true, free_at = now(), free_why = 'test' where id = aE;
  execute 'set local role authenticated';
  perform crm_claim(aE);
  execute 'reset role';
  if not exists (select 1 from crm_outreach_messages where attempt_id = aE and status = 'scheduled')
     and (select count(*) from crm_outreach_messages where attempt_id = aE and reason = 'claimed by Carl') = 3
     and (select outreach_state from crm_attempts where id = aE) = 'stopped' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O6 claim; '; end if;

  -- ── O7 STOP cancels texts only; email opt-out cancels email; evidence kept
  execute 'set local role authenticated';
  perform crm_outreach_simulate(aF, 'stop');
  if (select count(*) from crm_outreach_messages where attempt_id = aF and channel = 'sms' and status = 'suppressed' and reason = 'opted out of texts') = 3
     and (select count(*) from crm_outreach_messages where attempt_id = aF and channel = 'email' and status = 'scheduled') = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O7a stop; '; end if;
  perform crm_set_contact(dF, 'email', false, 'driver asked by phone');
  if not exists (select 1 from crm_outreach_messages where attempt_id = aF and status = 'scheduled')
     and (select count(*) from crm_consent_log where driver_id = dF) = 3
     and (select count(*) from crm_consent_log where driver_id = dF and change = 'optout') = 2 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O7b email optout; '; end if;
  begin perform crm_set_contact(dF, 'sms', true, '  '); bad := bad + 1; r := r || 'FAIL O7c consent without source; '; exception when others then ok := ok + 1; end;
  begin perform crm_set_contact(dF, 'email', true, 'x', 'not-an-email'); bad := bad + 1; r := r || 'FAIL O7d bad email; '; exception when others then ok := ok + 1; end;

  -- ── O8 wrong number cancels texts
  execute 'reset role';
  update crm_drivers set phone_bad = true where id = dG;
  if (select count(*) from crm_outreach_messages where attempt_id = aG and status = 'suppressed' and reason = 'wrong number') = 3 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O8 wrong number; '; end if;

  -- ── O9 a message that missed its day is not sent late
  update crm_outreach_messages set due_at = now() - interval '2 days' where attempt_id = aH and day = 1;
  perform crm_run_jobs();
  if (select status || '|' || reason from crm_outreach_messages where attempt_id = aH and day = 1) = 'suppressed|missed its day (outreach was off)' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O9 late send; '; end if;

  -- ── O10 outreach off: nothing goes
  update crm_outreach_messages set due_at = now() - interval '1 minute' where attempt_id = aN and day = 1;
  update crm_settings set outreach_mode = 'off' where id = 1;
  perform crm_run_jobs();
  if (select status from crm_outreach_messages where attempt_id = aN and day = 1) = 'scheduled' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL O10 off still sent; '; end if;
  update crm_settings set outreach_mode = 'test' where id = 1;

  -- ── O11 no 'live' value exists
  begin update crm_settings set outreach_mode = 'live' where id = 1; bad := bad + 1; r := r || 'FAIL O11a live outreach; '; exception when others then ok := ok + 1; end;
  begin update crm_settings set meta_mode = 'live' where id = 1; bad := bad + 1; r := r || 'FAIL O11b live meta; '; exception when others then ok := ok + 1; end;

  -- ── O12 preview explains blocks
  execute 'set local role authenticated';
  j := crm_outreach_preview(aB);
  if j->'sms'->>'block' = 'no text consent' and j->'email'->>'block' = 'no email address' and length(j->'sms'->>'body') <= 153 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O12 preview ' || j::text || '; '; end if;

  -- ── O13 access
  begin perform crm_outreach_tick(); bad := bad + 1; r := r || 'FAIL O13a Carl ran tick; '; exception when others then ok := ok + 1; end;
  begin insert into crm_outreach_messages (attempt_id, driver_id, channel, day, due_at, idem_key) values (aB, dA, 'sms', 1, now(), 'x'); bad := bad + 1; r := r || 'FAIL O13b direct insert; '; exception when others then ok := ok + 1; end;
  begin insert into crm_meta_events (id, application_id, event_type) select 'x', application_id, 'Lead' from crm_attempts where id = aB; bad := bad + 1; r := r || 'FAIL O13c meta insert; '; exception when others then ok := ok + 1; end;
  perform set_config('request.jwt.claims', json_build_object('sub', u_disp, 'role', 'authenticated')::text, true);
  begin perform crm_outreach_preview(aB); bad := bad + 1; r := r || 'FAIL O13d dispatcher preview; '; exception when others then ok := ok + 1; end;
  begin perform crm_meta_list(); bad := bad + 1; r := r || 'FAIL O13e dispatcher meta; '; exception when others then ok := ok + 1; end;
  begin perform crm_set_contact(dA, 'sms', false, 'x'); bad := bad + 1; r := r || 'FAIL O13f dispatcher contact; '; exception when others then ok := ok + 1; end;
  if (select count(*) from crm_outreach_messages) = 0 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL O13g dispatcher sees log; '; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  begin j := crm_outreach_tick(); if j ? 'outreach_sent_test' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL O13h tick result; '; end if;
  exception when others then bad := bad + 1; r := r || 'FAIL O13h admin tick ' || sqlerrm || '; '; end;
  execute 'reset role';
  begin
    execute 'set local role anon';
    perform crm_set_contact(dA, 'sms', false, 'x');
    bad := bad + 1; r := r || 'FAIL O13i anon; ';
  exception when others then ok := ok + 1; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  -- ── M1 screening, notes and qualification create nothing; "wants" creates one
  -- ── O14 a REAL driver is never enrolled or simulated in test mode; email can be saved without consent
  execute 'reset role';
  update crm_settings set test_mode = false where id = 1;
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Lima Realdriver', '5550122050', 'Indeed', null, null, true); aL := (j->>'attempt_id')::uuid;
  perform crm_set_contact((j->>'driver_id')::uuid, 'email', null, null, 'lima@example.com');
  perform crm_end_attempt(aL, 'stopped_responding', 'Driver');
  begin perform crm_outreach_simulate(aL, 'stop'); bad := bad + 1; r := r || 'FAIL O14a simulate on real; '; exception when others then ok := ok + 1; end;
  execute 'reset role';
  perform crm_run_jobs();
  select * into x from crm_drivers where id = (j->>'driver_id')::uuid;
  if not exists (select 1 from crm_outreach_messages where attempt_id = aL) and (select outreach_state from crm_attempts where id = aL) = 'none'
     and (select is_test from crm_attempts where id = aL) = false and x.email = 'lima@example.com' and not x.email_consent and not x.sms_opt_out
     and not exists (select 1 from crm_consent_log where driver_id = x.id) then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL O14b real driver touched; '; end if;
  update crm_settings set test_mode = true where id = 1;
  execute 'set local role authenticated';

  j := crm_add_manual_lead('India Tester', '5550122010', 'Indeed'); aI := (j->>'attempt_id')::uuid;
  perform crm_log_call(aI, 'no_answer', null, null, null, null, 'left a voicemail');
  perform crm_log_call(aI, 'answered', null, 5, 'yes', null, 'screening notes');
  if not exists (select 1 from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aI) then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M1a event before wants; '; end if;
  perform crm_record_wants(aI);
  perform crm_request_docs(aI); perform crm_docs_received(aI); perform crm_mvr_decision(aI, true, true, 5, 'yes');
  perform crm_advance(aI, 'ch_pending'); perform crm_advance(aI, 'ch_cleared', true);
  select e.id into ev from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aI;
  j := crm_meta_list();
  if jsonb_array_length(j) >= 1 and j->0->'eligibility' ? 'code' and j->0 ? 'payload' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL M1c list; '; end if;
  execute 'reset role';
  if (select count(*) from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aI) = 1
     and ev = (select ap.ref from crm_applications ap join crm_attempts a on a.application_id = ap.id where a.id = aI) || ':DriverWantsToProceed'
     and crm_meta_eligibility(ev)->>'code' = 'internal' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M1b ' || coalesce(ev, '-') || '; '; end if;

  -- ── M2 Instant Form lead: Lead + wants, allowlisted payload, hashed phone only
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Mike Metaform', '5550122020', 'Meta', null, '987654321012345', true); aM := (j->>'attempt_id')::uuid;
  perform crm_log_call(aM, 'answered', null, 2, 'unsure', 'proceed');
  execute 'reset role';
  select count(*) into n from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aM;
  select e.id into ev from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aM and e.event_type = 'DriverWantsToProceed';
  pay := crm_meta_payload_internal(ev);
  if n = 2 and crm_meta_eligibility(ev)->>'code' = 'ready'
     and (select array_agg(k order by k) from jsonb_object_keys(pay) k) = array['action_source','custom_data','event_id','event_name','event_time','user_data']
     and (select bool_and(k in ('ph','fbc','fbp','lead_id')) from jsonb_object_keys(pay->'user_data') k)
     and pay->'user_data'->'ph'->>0 = encode(extensions.digest('15550122020', 'sha256'), 'hex')
     and pay->'user_data'->>'lead_id' = '987654321012345' and pay->>'event_id' = ev and pay->>'action_source' = 'system_generated'
     and pay::text not like '%Mike%' and pay::text not like '%5550122020%' and pay::text not like '%Metaform%' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M2 payload n=' || n || ' ' || coalesce(pay::text, '-') || '; '; end if;

  -- ── M3 fake send: failure then retry with the same id; repeat is a no-op
  execute 'set local role authenticated';
  perform crm_meta_send_test(ev, true);
  select * into x from crm_meta_events where id = ev;
  if x.delivery = 'failed' and x.tries = 1 and x.last_error like 'Timeout%' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL M3a fail; '; end if;
  perform crm_meta_send_test(ev);
  perform crm_meta_send_test(ev);
  select * into x from crm_meta_events where id = ev;
  if x.delivery = 'accepted_test' and x.tries = 2 and x.test_receipt like 'FAKE-%' and x.last_error is null then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M3b retry ' || x.delivery || ' tries=' || x.tries || '; '; end if;

  -- ── M4 Meta lead entered without its lead ID: needs match, cannot be sent
  j := crm_add_manual_lead('Quebec Tester', '5550122021', 'Meta'); aQ := (j->>'attempt_id')::uuid;
  perform crm_record_wants(aQ);
  select e.id into ev from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aQ;
  begin perform crm_meta_send_test(ev); bad := bad + 1; r := r || 'FAIL M4a sent without match; '; exception when others then ok := ok + 1; end;
  execute 'reset role';
  if crm_meta_eligibility(ev)->>'code' = 'needs_match' and (select count(*) from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aQ) = 1 then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M4b; '; end if;

  -- ── M5 website: click ids kept; withheld until VGN confirms; needs match without ids
  insert into driver_leads (full_name, phone, consent, source, test, fbc, fbp)
    values ('Whiskey Website', '5550122030', true, 'vgn-site', true, 'fb.1.1733300000000.AbCdEf', 'fb.1.1733300000000.123456') returning id into lid;
  select a.id into aW from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = lid;
  insert into driver_leads (full_name, phone, consent, source, test) values ('Xray Website', '5550122031', true, 'vgn-site', true) returning id into lid;
  select a.id into aW2 from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = lid;
  execute 'set local role authenticated';
  perform crm_record_wants(aW); perform crm_record_wants(aW2);
  execute 'reset role';
  select e.id into ev from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aW;
  select e.id into s from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aW2;
  if (select meta_fbc from crm_applications ap join crm_attempts a on a.application_id = ap.id where a.id = aW) = 'fb.1.1733300000000.AbCdEf'
     and crm_meta_eligibility(ev)->>'code' = 'withheld' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M5a website ' || coalesce(crm_meta_eligibility(ev)::text, '-') || '; '; end if;
  update crm_settings set meta_share_website = true where id = 1;
  if crm_meta_eligibility(ev)->>'code' = 'ready' and crm_meta_eligibility(s)->>'code' = 'needs_match'
     and crm_meta_payload_internal(ev)->'user_data'->>'fbc' = 'fb.1.1733300000000.AbCdEf' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M5b; '; end if;
  update crm_settings set meta_share_website = false where id = 1;

  -- ── M6 a later attempt never creates a second event
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Juliet Tester', '5550122040', 'Craigslist'); aJ := (j->>'attempt_id')::uuid;
  perform crm_log_call(aJ, 'answered', null, 3, 'yes', 'proceed');
  perform crm_end_attempt(aJ, 'changed_mind', 'Driver');
  execute 'reset role';
  update crm_attempts set is_free = true, free_at = now(), free_why = 'test' where id = aJ;
  execute 'set local role authenticated';
  j := crm_claim(aJ); aJ2 := (j->>'attempt_id')::uuid;
  perform crm_record_wants(aJ2);
  execute 'reset role';
  if (select count(*) from crm_meta_events e join crm_attempts a on a.application_id = e.application_id where a.id = aJ) = 1
     and (select wants_at from crm_attempts where id = aJ2) is not null then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL M6 second event; '; end if;

  -- ── M7 switched off: no sends
  update crm_settings set meta_mode = 'off' where id = 1;
  execute 'set local role authenticated';
  begin perform crm_meta_send_test(ev); bad := bad + 1; r := r || 'FAIL M7 sent while off; '; exception when others then ok := ok + 1; end;
  execute 'reset role';
  update crm_settings set meta_mode = 'test' where id = 1;

  -- ── M8 exact event count: India 1, Mike 2, Quebec 1, Whiskey 1, Xray 1, Juliet 1; outreach drivers 0
  select count(*) - n0 into n from crm_meta_events;
  if n = 7 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL M8 events=' || n || '; '; end if;

  raise exception 'RESULT ok=% bad=% %', ok, bad, r;
end $t$;
