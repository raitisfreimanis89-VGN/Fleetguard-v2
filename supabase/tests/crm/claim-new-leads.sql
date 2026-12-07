-- New leads under "Nobody — first to claim" (030_crm_claim_new_leads). One
-- transaction that cancels itself. Covers: website leads arrive without an owner;
-- crm_unclaimed lists them newest first; first claim wins and the loser is told
-- who won; admin must pick an owner; returning drivers keep the old claim path;
-- dispatchers and outsiders are refused.
DO $t$
declare ok int := 0; bad int := 0; r text := ''; u_carl uuid; u_ray uuid; u_adm uuid; u_disp uuid;
  l1 uuid; l2 uuid; l3 uuid; a1 uuid; a2 uuid; a3 uuid; j jsonb; aR uuid;
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select user_id into u_ray from crm_team where display_name = 'Ray';
  select id into u_adm from profiles where role = 'admin' and banned_at is null limit 1;
  select id into u_disp from profiles where role = 'dispatcher' and id not in (select user_id from crm_team) limit 1;
  update crm_settings set assign_mode = 'claim', intake_mode = 'all' where id = 1;
  insert into driver_leads (full_name, phone, consent, source, recruiter, created_at) values ('Claim Test One', '+15550136001', true, 'indeed', 'Either', now() - interval '3 minutes') returning id into l1;
  insert into driver_leads (full_name, phone, consent, source, recruiter, created_at) values ('Claim Test Two', '+15550136002', true, 'indeed', 'Ray', now() - interval '2 minutes') returning id into l2;
  insert into driver_leads (full_name, phone, consent, source, recruiter, created_at) values ('Claim Test Three', '+15550136003', true, 'craigslist', 'Carl', now() - interval '1 minute') returning id into l3;
  select a.id into a1 from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = l1;
  select a.id into a2 from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = l2;
  select a.id into a3 from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = l3;
  if (select count(*) from crm_attempts where id in (a1, a2, a3) and owner_id is null) = 3 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL not unassigned; '; end if;

  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_unclaimed();
  if j->0->>'attempt_id' = a3::text and j->1->>'attempt_id' = a2::text and j->2->>'attempt_id' = a1::text then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL unclaimed newest first; '; end if;
  j := crm_claim(a1);
  if (j->>'new_lead')::boolean and (select owner_id from crm_attempts where id = a1) = u_carl
     and (select count(*) from crm_attempts where application_id = (select application_id from crm_attempts where id = a1)) = 1
     and exists (select 1 from crm_activities where attempt_id = a1 and kind = 'claim' and body like 'Claimed by Carl (new lead%') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL Carl claim; '; end if;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin perform crm_claim(a1); bad := bad + 1; r := r || 'FAIL Ray stole it; ';
  exception when others then if sqlerrm = 'Already claimed by Carl.' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL msg ' || sqlerrm || '; '; end if; end;
  perform crm_claim(a2);
  j := crm_unclaimed();
  if (select owner_id from crm_attempts where id = a2) = u_ray
     and not exists (select 1 from jsonb_array_elements(j) e where (e->>'attempt_id')::uuid in (a1, a2))
     and exists (select 1 from jsonb_array_elements(j) e where (e->>'attempt_id')::uuid = a3) then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL after Ray claim; '; end if;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_adm, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin perform crm_claim(a3); bad := bad + 1; r := r || 'FAIL admin without owner; '; exception when others then ok := ok + 1; end;
  perform crm_claim(a3, 'Carl');
  if (select owner_id from crm_attempts where id = a3) = u_carl then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL admin pick; '; end if;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Claim Return Driver', '5550136009', 'Indeed', 'Carl'); aR := (j->>'attempt_id')::uuid;
  perform crm_log_call(aR, 'answered', null, 3, 'yes', 'proceed');
  perform crm_end_attempt(aR, 'changed_mind', 'Driver');
  perform crm_record_reply(aR, 'back again');
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_ray, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_claim(aR);
  if (select x.n || '/' || x.status from crm_attempts x where x.id = (j->>'attempt_id')::uuid) = '2/open' and (select claimed_by from crm_attempts where id = aR) = 'Ray' then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL returning path; '; end if;
  begin perform crm_claim(aR); bad := bad + 1; r := r || 'FAIL double return claim; ';
  exception when others then if sqlerrm = 'Already claimed by Ray.' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL return msg ' || sqlerrm || '; '; end if; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', u_disp, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin perform crm_unclaimed(); bad := bad + 1; r := r || 'FAIL dispatcher list; '; exception when insufficient_privilege then ok := ok + 1; end;
  begin perform crm_claim(a3); bad := bad + 1; r := r || 'FAIL dispatcher claim; '; exception when insufficient_privilege then ok := ok + 1; end;
  execute 'reset role';
  if not has_function_privilege('anon', 'public.crm_unclaimed()', 'EXECUTE') and not has_function_privilege('anon', 'public.crm_claim(uuid,text)', 'EXECUTE') then ok := ok + 1;
  else bad := bad + 1; r := r || 'FAIL anon grants; '; end if;
  raise exception 'CLAIM NEW LEADS TEST (cancelled): ok=% bad=% %', ok, bad, r;
end $t$;
