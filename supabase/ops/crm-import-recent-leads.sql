-- crm-import-recent-leads.sql: OPTIONAL. Files existing website leads into the CRM.
-- Not part of go-live; run only if VGN decides to. Safe to run twice (a lead that
-- already has a CRM application is skipped). Each lead starts at "Application
-- received" with its original date, the owner comes from the assignment rule
-- (driver's choice; "Either" per CRM settings), and repeat phones are flagged for
-- review, not merged. Change the interval to import a different window.

do $$
declare r record; n int := 0;
begin
  for r in
    select l.id from public.driver_leads l
    where not coalesce(l.test, false)
      and l.created_at >= now() - interval '30 days'
      and not exists (select 1 from public.crm_applications a where a.lead_id = l.id)
    order by l.created_at
  loop
    if public.crm_intake_from_lead(r.id) is not null then n := n + 1; end if;
  end loop;
  raise notice 'Imported % website leads into the CRM', n;
end $$;
