-- Who added a lead (031_crm_added_by). One transaction that cancels itself.
-- Covers: an admin's manual lead is logged under the admin's CRM name, not
-- "Admin"; an admin without a name still shows "Admin"; a recruiter's lead
-- shows the recruiter; the pop-up list says who added a manual lead and nothing
-- for a website lead; CRM users can read the names, nobody can write them,
-- outsiders see nothing, and crm_user_name is not callable from the app.
-- Afterwards reset crm_app_seq to the highest real APP number (sequences do not
-- roll back).
DO $t$
declare ok int := 0; bad int := 0; r text := ''; u_carl uuid; u_adm uuid; u_disp uuid;
  j jsonb; aA uuid; aC uuid; aW uuid; l1 uuid; n int;
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select id into u_adm from profiles where role = 'admin' and banned_at is null and id not in (select user_id from crm_team) limit 1;
  select id into u_disp from profiles where role = 'dispatcher' and id not in (select user_id from crm_team) limit 1;
  update crm_settings set assign_mode = 'claim', intake_mode = 'all' where id = 1;
  insert into crm_staff_names (user_id, display_name) values (u_adm, 'Test Admin Name')
    on conflict (user_id) do update set display_name = excluded.display_name;

  -- 1. Admin adds a lead with no owner: history and timeline carry the admin's name.
  perform set_config('request.jwt.claims', json_build_object('sub', u_adm, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Added By Admin Test', '5550137001', 'Indeed'); aA := (j->>'attempt_id')::uuid;
  execute 'reset role';
  if exists (select 1 from crm_activities where attempt_id = aA and kind = 'intake' and actor_name = 'Test Admin Name')
     and exists (select 1 from crm_attempt_milestones where attempt_id = aA and milestone = 'app_received' and by_name = 'Test Admin Name')
     and (select ap.created_by from crm_attempts a join crm_applications ap on ap.id = a.application_id where a.id = aA) = u_adm
  then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL admin name in history; '; end if;

  -- 2. Recruiter adds a lead: shown as the recruiter.
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_add_manual_lead('Added By Carl Test', '5550137002', 'Craigslist'); aC := (j->>'attempt_id')::uuid;
  execute 'reset role';
  if exists (select 1 from crm_activities where attempt_id = aC and kind = 'intake' and actor_name = 'Carl')
     and crm_user_name((select ap.created_by from crm_attempts a join crm_applications ap on ap.id = a.application_id where a.id = aC)) = 'Carl'
  then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL Carl name; '; end if;

  -- 3. Website lead: no "added by".
  insert into driver_leads (full_name, phone, consent, source, recruiter) values ('Added By Web Test', '+15550137003', true, 'indeed', 'Either') returning id into l1;
  select a.id into aW from crm_attempts a join crm_applications ap on ap.id = a.application_id where ap.lead_id = l1;

  -- 4. The pop-up list (read as Carl).
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_unclaimed();
  if (select e->>'added_by' from jsonb_array_elements(j) e where (e->>'attempt_id')::uuid = aA) = 'Test Admin Name'
     and exists (select 1 from jsonb_array_elements(j) e where (e->>'attempt_id')::uuid = aW and e->'added_by' = 'null'::jsonb)
  then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL unclaimed added_by; '; end if;

  -- 5. Carl can read the names but not write them.
  select count(*) into n from crm_staff_names where user_id = u_adm;
  if n = 1 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL Carl read names; '; end if;
  begin insert into crm_staff_names (user_id, display_name) values (u_carl, 'Hacked'); bad := bad + 1; r := r || 'FAIL Carl wrote names; ';
  exception when insufficient_privilege then ok := ok + 1; end;
  begin update crm_staff_names set display_name = 'Hacked' where user_id = u_adm; bad := bad + 1; r := r || 'FAIL Carl updated names; ';
  exception when insufficient_privilege then ok := ok + 1; end;
  begin perform crm_user_name(u_adm); bad := bad + 1; r := r || 'FAIL app can call crm_user_name; ';
  exception when insufficient_privilege then ok := ok + 1; end;
  execute 'reset role';

  -- 6. A dispatcher outside the CRM sees no names.
  perform set_config('request.jwt.claims', json_build_object('sub', u_disp, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from crm_staff_names;
  if n = 0 then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL dispatcher sees names; '; end if;
  execute 'reset role';

  -- 7. Admin with no name set still shows "Admin" (crm_actor_name is internal:
  --    called here as the owner, with the admin's login claims).
  delete from crm_staff_names where user_id = u_adm;
  perform set_config('request.jwt.claims', json_build_object('sub', u_adm, 'role', 'authenticated')::text, true);
  if crm_actor_name() = 'Admin' then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL unnamed admin; '; end if;

  -- 8. Grants: anon cannot read names or call the resolver.
  if not has_table_privilege('anon', 'public.crm_staff_names', 'SELECT')
     and not has_function_privilege('anon', 'public.crm_user_name(uuid)', 'EXECUTE')
     and not has_function_privilege('authenticated', 'public.crm_user_name(uuid)', 'EXECUTE')
  then ok := ok + 1; else bad := bad + 1; r := r || 'FAIL grants; '; end if;

  raise exception 'ADDED BY TEST (cancelled): ok=% bad=% %', ok, bad, r;
end $t$;
