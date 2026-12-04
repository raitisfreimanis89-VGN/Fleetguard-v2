-- Runs every real (non-test) website lead through the live CRM intake, the jobs
-- and every report, inside one transaction that cancels itself at the end.
-- Prints counts only: no names or phone numbers. Nothing is kept.
-- Result 2026-12-04: every real lead filed with 0 errors and one application
-- per lead; all reports ran. (Counts are kept in the private release record.)
DO $t$
declare
  rec record; ok_n int := 0; err_n int := 0; errs jsonb := '{}'::jsonb; n30 int; u_carl uuid; j jsonb; s text := '';
  leads_before int; leads_after int;
begin
  select user_id into u_carl from crm_team where display_name = 'Carl';
  select count(*) into leads_before from driver_leads;
  select count(*) into n30 from driver_leads l where not coalesce(l.test, false) and l.created_at >= now() - interval '30 days'
    and not exists (select 1 from crm_applications a where a.lead_id = l.id);
  for rec in select id from driver_leads where not coalesce(test, false) order by created_at loop
    begin
      if crm_intake_from_lead(rec.id) is not null then ok_n := ok_n + 1; end if;
    exception when others then
      err_n := err_n + 1;
      errs := jsonb_set(errs, array[left(sqlerrm, 60)], to_jsonb(coalesce((errs->>left(sqlerrm, 60))::int, 0) + 1));
    end;
  end loop;
  select count(*) into leads_after from driver_leads;
  s := 'leads=' || leads_before || ' (unchanged=' || (leads_before = leads_after) || ') would_import_30d=' || n30
    || ' filed=' || ok_n || ' errors=' || err_n || ' ' || errs::text
    || ' | apps=' || (select count(*) from crm_applications) || ' one_per_lead=' || ((select count(*) from crm_applications) = (select count(distinct lead_id) from crm_applications))
    || ' | by_source=' || (select jsonb_object_agg(source, c) from (select source, count(*) c from crm_applications group by source) x)::text
    || ' | by_owner=' || (select jsonb_object_agg(coalesce(t.display_name, 'none'), c) from (select owner_id, count(*) c from crm_attempts group by owner_id) x left join crm_team t on t.user_id = x.owner_id)::text
    || ' | shared_phone_flags=' || (select count(*) from crm_drivers where review_with is not null)
    || ' | sms_consent=' || (select count(*) from crm_drivers where sms_consent)
    || ' | meta_events=' || (select count(*) from crm_meta_events) || ' outreach_msgs=' || (select count(*) from crm_outreach_messages);
  j := crm_run_jobs();
  s := s || ' | jobs ok outreach_enrolled=' || (j->>'outreach_enrolled') || ' sent=' || (j->>'outreach_sent_test');
  perform set_config('request.jwt.claims', json_build_object('sub', u_carl, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  j := crm_report_sources(current_date - 365, current_date, null, now());   s := s || ' | sources_total=' || (j->>'total');
  j := crm_report_waiting();                                                 s := s || ' waiting_total=' || (j->>'total');
  j := crm_report_conversion(current_date - 365, current_date, now());       s := s || ' conversion_cohort=' || (j->>'cohort');
  j := crm_report_losses(current_date - 365, current_date);                  s := s || ' losses=' || (j->>'total') || ' meta_list=' || jsonb_array_length(crm_meta_list());
  execute 'reset role';
  raise exception 'MIGRATION CHECK (rolled back): %', s;
end $t$;
-- Afterwards (sequences do not roll back), while the CRM has no applications:
-- select case when not exists (select 1 from public.crm_applications) then setval('public.crm_app_seq', 1000) end;
