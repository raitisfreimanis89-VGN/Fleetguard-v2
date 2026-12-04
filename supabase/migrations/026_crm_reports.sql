-- 026_crm_reports.sql: VGN recruiting CRM, Phase 4 reports. READ-ONLY functions.
-- Definitions follow 02_ENGINEERING_HANDOFF.md "Reporting definitions":
--   * losses     : attempts by EXIT DATE (workspace timezone); share = exits at a
--                  stage / all exits in the period; reason, decider, recorder, owner
--                  at exit. A later return never removes the earlier loss.
--   * waiting    : open attempts now, by exact milestone, age, owner, overdue work.
--   * conversion : an entry cohort (attempts whose "Application received" falls in
--                  the period); per milestone entered / progressed / exited / still
--                  waiting as of a cutoff; conversion = progressed / entered.
--   * sources    : distinct APPLICATIONS received in the period, by original source
--                  (intake as a filter); a returning attempt is never a new acquisition.
-- Every count comes with the ids behind it, so the screen can open exactly those
-- drivers with the same filters. Test records (is_test) are excluded.

create function public.crm_ms_order() returns text[] language sql immutable as $$
  select array['app_received','first_conv','docs_requested','mvr_review','mvr_approved',
               'ch_pending','ch_cleared','dt_scheduled','dt_completed','dt_cleared','orientation']
$$;

-- ── Where did we lose drivers? ───────────────────────────────────────────────
create function public.crm_report_losses(p_from date, p_to date, p_owner text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare tz text := public.crm_tz(); v_owner uuid; res jsonb;
begin
  perform public.crm_require();
  if p_owner is not null then
    select user_id into v_owner from public.crm_team where display_name = p_owner;
    if v_owner is null then raise exception 'Unknown recruiter "%".', p_owner using errcode = '22023'; end if;
  end if;
  with x as (
    select a.id, a.driver_id, d.full_name, a.exit_milestone, a.exit_reason, a.exit_decided_by, a.exit_recorded_by,
           a.exit_at, a.exit_owner_id, a.status, a.is_free, a.claimed_by, a.return_at
    from public.crm_attempts a join public.crm_drivers d on d.id = a.driver_id
    where a.exit_at is not null and not a.is_test
      and (a.exit_at at time zone tz)::date between p_from and p_to
      and (v_owner is null or a.exit_owner_id = v_owner))
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'tz', tz, 'as_of', now(), 'owner', p_owner,
    'total',    (select count(*) from x),
    'eligible', (select count(*) from x where not public.crm_reason_closes(exit_reason)),
    'closed',   (select count(*) from x where public.crm_reason_closes(exit_reason)),
    'by_stage', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'count', c, 'ids', ids) order by c desc, ord)
                 from (select exit_milestone k, count(*) c, jsonb_agg(id) ids, min(array_position(public.crm_ms_order(), exit_milestone)) ord
                       from x group by exit_milestone) s), '[]'::jsonb),
    'by_reason', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'count', c, 'ids', ids) order by c desc, k)
                 from (select exit_reason k, count(*) c, jsonb_agg(id) ids from x group by exit_reason) s), '[]'::jsonb),
    'by_decider', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'count', c, 'ids', ids) order by c desc, k)
                 from (select exit_decided_by k, count(*) c, jsonb_agg(id) ids from x group by exit_decided_by) s), '[]'::jsonb),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
                 'attempt_id', id, 'driver_id', driver_id, 'name', full_name, 'stage', exit_milestone, 'reason', exit_reason,
                 'decided_by', exit_decided_by, 'recorded_by', exit_recorded_by,
                 'owner_at_exit', (select display_name from public.crm_team where user_id = x.exit_owner_id),
                 'exit_at', exit_at, 'return_at', return_at, 'claimed_by', claimed_by,
                 'now', case when status = 'closed' then 'closed' when claimed_by is not null then 'returned'
                             when is_free then 'free' else 'inactive' end) order by exit_at) from x), '[]'::jsonb)
  ) into res;
  return res;
end $$;

-- ── Where is work waiting today? ─────────────────────────────────────────────
create function public.crm_report_waiting(p_owner text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare tz text := public.crm_tz(); v_owner uuid; res jsonb;
begin
  perform public.crm_require();
  if p_owner is not null then
    select user_id into v_owner from public.crm_team where display_name = p_owner;
    if v_owner is null then raise exception 'Unknown recruiter "%".', p_owner using errcode = '22023'; end if;
  end if;
  with o as (
    select a.id, a.driver_id, d.full_name, a.milestone, a.milestone_at, a.owner_id, a.n,
           (select min(t.due_at) from public.crm_tasks t where t.attempt_id = a.id and t.status = 'open') as next_due,
           (select t.label from public.crm_tasks t where t.attempt_id = a.id and t.status = 'open' order by t.due_at limit 1) as next_label,
           coalesce((select jsonb_agg(distinct t.kind) from public.crm_tasks t where t.attempt_id = a.id and t.status = 'open' and t.due_at < now()), '[]'::jsonb) as overdue
    from public.crm_attempts a join public.crm_drivers d on d.id = a.driver_id
    where a.status = 'open' and not a.is_test and (v_owner is null or a.owner_id = v_owner))
  select jsonb_build_object(
    'tz', tz, 'as_of', now(), 'owner', p_owner,
    'total', (select count(*) from o),
    'overdue_total', (select count(*) from o where jsonb_array_length(overdue) > 0),
    'by_milestone', coalesce((select jsonb_agg(jsonb_build_object('key', milestone, 'count', c, 'oldest', oldest,
                       'overdue', ov, 'ids', ids, 'overdue_ids', ovids) order by array_position(public.crm_ms_order(), milestone))
                 from (select milestone, count(*) c, min(milestone_at) oldest,
                              count(*) filter (where jsonb_array_length(overdue) > 0) ov,
                              jsonb_agg(id) ids, coalesce(jsonb_agg(id) filter (where jsonb_array_length(overdue) > 0), '[]'::jsonb) ovids
                       from o group by milestone) s), '[]'::jsonb),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
                 'attempt_id', id, 'driver_id', driver_id, 'name', full_name, 'milestone', milestone, 'since', milestone_at,
                 'owner', (select display_name from public.crm_team where user_id = o.owner_id), 'n', n,
                 'next_due', next_due, 'next_label', next_label, 'overdue', overdue)
                 order by next_due nulls last, milestone_at) from o), '[]'::jsonb)
  ) into res;
  return res;
end $$;

-- ── Where does the process stall? (entry cohort, as of a cutoff) ────────────
create function public.crm_report_conversion(p_from date, p_to date, p_cutoff timestamptz default now(), p_owner text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare tz text := public.crm_tz(); v_owner uuid; v_order text[] := public.crm_ms_order(); res jsonb;
begin
  perform public.crm_require();
  if p_owner is not null then
    select user_id into v_owner from public.crm_team where display_name = p_owner;
    if v_owner is null then raise exception 'Unknown recruiter "%".', p_owner using errcode = '22023'; end if;
  end if;
  with cohort as (
    select a.id, a.exit_milestone, a.exit_at
    from public.crm_attempts a
    where not a.is_test and (v_owner is null or a.owner_id = v_owner or a.exit_owner_id = v_owner)
      and exists (select 1 from public.crm_attempt_milestones m
                  where m.attempt_id = a.id and m.milestone = 'app_received' and m.at <= p_cutoff
                    and (m.at at time zone tz)::date between p_from and p_to)),
  hist as (
    select distinct m.attempt_id, m.milestone, array_position(v_order, m.milestone) as pos
    from public.crm_attempt_milestones m join cohort c on c.id = m.attempt_id
    where m.at <= p_cutoff),
  calc as (
    select i as pos, v_order[i] as milestone,
      array(select h.attempt_id from hist h where h.milestone = v_order[i]) as entered,
      array(select h.attempt_id from hist h where h.milestone = v_order[i]
              and exists (select 1 from hist h2 where h2.attempt_id = h.attempt_id and h2.pos > i)) as progressed,
      array(select c.id from cohort c where c.exit_milestone = v_order[i] and c.exit_at <= p_cutoff
              and exists (select 1 from hist h where h.attempt_id = c.id and h.milestone = v_order[i])) as exited
    from generate_subscripts(v_order, 1) i)
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'cutoff', p_cutoff, 'tz', tz, 'owner', p_owner,
    'cohort', (select count(*) from cohort),
    'rows', (select jsonb_agg(jsonb_build_object(
               'key', milestone, 'entered', cardinality(entered), 'progressed', cardinality(progressed),
               'exited', cardinality(exited), 'waiting', cardinality(entered) - cardinality(progressed) - cardinality(exited),
               'ids', jsonb_build_object(
                 'entered', to_jsonb(entered), 'progressed', to_jsonb(progressed), 'exited', to_jsonb(exited),
                 'waiting', to_jsonb(array(select unnest(entered) except select unnest(progressed) except select unnest(exited)))))
             order by pos) from calc)
  ) into res;
  return res;
end $$;

-- ── Which sources work? (distinct applications, as of a cutoff) ──────────────
create function public.crm_report_sources(p_from date, p_to date, p_intake text default null, p_cutoff timestamptz default now())
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare tz text := public.crm_tz(); res jsonb;
begin
  perform public.crm_require();
  if p_intake is not null and p_intake not in ('form', 'manual') then raise exception 'Bad intake filter.' using errcode = '22023'; end if;
  with apps as (
    select ap.id, ap.source
    from public.crm_applications ap
    where not ap.is_test and ap.received_at <= p_cutoff
      and (ap.received_at at time zone tz)::date between p_from and p_to
      and (p_intake is null or ap.intake = p_intake)),
  att as (  -- attempts of those applications that existed at the cutoff
    select a.* from public.crm_attempts a join apps on apps.id = a.application_id where a.created_at <= p_cutoff),
  f as (
    select apps.id, apps.source,
      exists (select 1 from att a join public.crm_attempt_milestones m on m.attempt_id = a.id
              where a.application_id = apps.id and m.milestone = 'first_conv' and m.at <= p_cutoff) as conv,
      exists (select 1 from att a where a.application_id = apps.id and a.wants_at <= p_cutoff) as wants,
      exists (select 1 from att a where a.application_id = apps.id and a.qualified_at <= p_cutoff) as qual,
      exists (select 1 from att a join public.crm_attempt_milestones m on m.attempt_id = a.id
              where a.application_id = apps.id and m.milestone = 'orientation' and m.at <= p_cutoff) as orient,
      exists (select 1 from att a where a.application_id = apps.id
              and (a.exit_at is null or a.exit_at > p_cutoff)
              and not exists (select 1 from public.crm_attempt_milestones m where m.attempt_id = a.id and m.milestone = 'orientation' and m.at <= p_cutoff)) as in_progress
    from apps)
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'cutoff', p_cutoff, 'tz', tz, 'intake', p_intake,
    'total', (select count(*) from f),
    'rows', coalesce((select jsonb_agg(obj order by n desc, source) from (
               select source, count(*) as n, jsonb_build_object(
                 'key', source, 'applications', count(*),
                 'first_conv', count(*) filter (where conv), 'wants', count(*) filter (where wants),
                 'qualified', count(*) filter (where qual), 'orientation', count(*) filter (where orient),
                 'in_progress', count(*) filter (where in_progress),
                 'ids', jsonb_build_object(
                   'applications', jsonb_agg(id), 'first_conv', coalesce(jsonb_agg(id) filter (where conv), '[]'::jsonb),
                   'wants', coalesce(jsonb_agg(id) filter (where wants), '[]'::jsonb), 'qualified', coalesce(jsonb_agg(id) filter (where qual), '[]'::jsonb),
                   'orientation', coalesce(jsonb_agg(id) filter (where orient), '[]'::jsonb), 'in_progress', coalesce(jsonb_agg(id) filter (where in_progress), '[]'::jsonb))) as obj
               from f group by source) s), '[]'::jsonb)
  ) into res;
  return res;
end $$;

do $$
declare f text;
begin
  execute 'revoke all on function public.crm_ms_order() from public, anon, authenticated';
  foreach f in array array['crm_report_losses(date,date,text)', 'crm_report_waiting(text)',
    'crm_report_conversion(date,date,timestamptz,text)', 'crm_report_sources(date,date,text,timestamptz)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
