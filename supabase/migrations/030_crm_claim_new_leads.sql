-- 030_crm_claim_new_leads.sql: "Nobody — first to claim" now works for NEW leads.
-- With assign_mode = 'claim' every website lead arrives without an owner, but
-- crm_claim only handled returning drivers (inactive, in the free queue), so a
-- new lead could not be claimed at all. Now:
--   * crm_claim on an open attempt that nobody owns gives it to the claimer:
--     one conditional UPDATE, so if Carl and Ray click together exactly one wins
--     and the other is told who did. Same attempt, no new one. Returning drivers
--     keep the old path unchanged.
--   * crm_unclaimed() lists the open leads nobody owns yet (newest first): the
--     recruiter pop-up, menu badge and tab count poll it once a minute.

create or replace function public.crm_claim(p_attempt uuid, p_owner_name text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a public.crm_attempts; v_owner uuid; v_name text; v_actor text; v_new uuid; v_n int; v_prev_owner text;
begin
  perform public.crm_require();
  v_actor := public.crm_actor_name();
  if p_owner_name is not null then
    select user_id, display_name into v_owner, v_name from public.crm_team where display_name = p_owner_name and active;
  else
    select user_id, display_name into v_owner, v_name from public.crm_team where user_id = auth.uid() and active;
  end if;
  if v_owner is null then raise exception 'Pick which recruiter takes this driver.' using errcode = 'P0001'; end if;

  -- A new lead nobody owns yet: first claim wins, on the same attempt.
  update public.crm_attempts set owner_id = v_owner
   where id = p_attempt and status = 'open' and owner_id is null
   returning * into a;
  if found then
    update public.crm_tasks set owner_id = v_owner where attempt_id = a.id and status = 'open' and owner_id is null;
    perform public.crm_log(a.id, 'claim', 'Claimed by ' || v_name || ' (new lead, first to claim)', v_actor);
    return jsonb_build_object('msg', v_name || ' owns this new lead now.', 'attempt_id', a.id, 'new_lead', true);
  end if;
  select * into a from public.crm_attempts where id = p_attempt;
  if not found then raise exception 'Driver not found.' using errcode = 'P0001'; end if;
  if a.status = 'open' then
    raise exception 'Already claimed by %.', coalesce((select display_name from public.crm_team where user_id = a.owner_id), 'someone else')
      using errcode = 'P0001';
  end if;

  -- A returning driver in the free queue (unchanged from 025).
  update public.crm_attempts set claimed_by = v_name, claimed_at = now(), is_free = false
   where id = p_attempt and status = 'inactive' and is_free and claimed_by is null
   returning * into a;
  if not found then
    select * into a from public.crm_attempts where id = p_attempt;
    if a.claimed_by is not null then raise exception 'Already claimed by %.', a.claimed_by using errcode = 'P0001'; end if;
    raise exception 'This driver is not in the free queue.' using errcode = 'P0001';
  end if;
  select coalesce(max(n), 0) + 1 into v_n from public.crm_attempts where application_id = a.application_id;
  insert into public.crm_attempts (application_id, driver_id, n, owner_id, milestone, milestone_at, is_test)
    values (a.application_id, a.driver_id, v_n, v_owner, 'app_received', now(), a.is_test) returning id into v_new;
  insert into public.crm_attempt_milestones (attempt_id, milestone, by_name) values (v_new, 'app_received', v_actor);
  select display_name into v_prev_owner from public.crm_team where user_id = a.exit_owner_id;
  perform public.crm_log(v_new, 'claim', 'Claimed by ' || v_name || ' — attempt #' || v_n || '. Previous: '
    || public.crm_reason_label(a.exit_reason) || ' at "' || public.crm_ms_label(a.exit_milestone) || '" on '
    || to_char(a.exit_at at time zone public.crm_tz(), 'Mon FMDD') || ', owner ' || coalesce(v_prev_owner, '—'), v_actor);
  perform public.crm_log(a.id, 'claim', 'Claimed by ' || v_name || ' — new attempt #' || v_n || ' opened', v_actor);
  return jsonb_build_object('msg', v_name || ' owns attempt #' || v_n || '. The original source and the earlier history stay on the profile.', 'attempt_id', v_new);
end $$;

create or replace function public.crm_unclaimed() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.crm_require();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'attempt_id', a.id, 'driver_id', d.id, 'name', d.full_name, 'source', ap.source, 'intake', ap.intake,
             'ref', ap.ref, 'received_at', ap.received_at, 'is_test', a.is_test)
           order by ap.received_at desc)
      from public.crm_attempts a
      join public.crm_applications ap on ap.id = a.application_id
      join public.crm_drivers d on d.id = a.driver_id
     where a.status = 'open' and a.owner_id is null), '[]'::jsonb);
end $$;

revoke all on function public.crm_claim(uuid, text) from public, anon;
grant execute on function public.crm_claim(uuid, text) to authenticated;
revoke all on function public.crm_unclaimed() from public, anon;
grant execute on function public.crm_unclaimed() to authenticated;
