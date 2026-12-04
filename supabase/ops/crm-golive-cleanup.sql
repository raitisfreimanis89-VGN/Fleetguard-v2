-- crm-golive-cleanup.sql: removes the TEST records used while building the CRM.
-- Run once at go-live, after 024. Only rows flagged is_test / test are touched.

-- CRM test drivers; their applications, attempts, history, milestones and
-- follow-ups go with them (ON DELETE CASCADE).
delete from public.crm_drivers where is_test;

-- Test leads sent through the form handler during the CRM checks (if any).
delete from public.crm_intake_errors
 where lead_id in (select id from public.driver_leads where test and full_name like 'TEST CRM %');
delete from public.driver_leads where test and full_name like 'TEST CRM %';

-- Test runs used up application numbers. If no real application exists yet,
-- restart numbering so the first real one is APP-1001.
select case when not exists (select 1 from public.crm_applications)
            then setval('public.crm_app_seq', 1000, true) end as numbering_reset_to;

-- What is left: should be 0 test rows.
select (select count(*) from public.crm_drivers where is_test)                              as crm_test_drivers,
       (select count(*) from public.driver_leads where test and full_name like 'TEST CRM %') as crm_test_leads,
       (select count(*) from public.crm_drivers)                                             as crm_drivers_total;
