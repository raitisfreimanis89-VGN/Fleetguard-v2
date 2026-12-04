-- 028_crm_release_hardening.sql: Phase 6 release check. Supabase's security
-- advisor flagged six small CRM helper functions for a mutable search_path
-- (lint 0011). They are pure label/lookup functions, not SECURITY DEFINER, and
-- touch no tables, so the risk was low; pinning the path clears the lint.
-- No behaviour change.
alter function public.crm_norm_phone(text)     set search_path = public;
alter function public.crm_map_source(text)     set search_path = public;
alter function public.crm_ms_label(text)       set search_path = public;
alter function public.crm_reason_label(text)   set search_path = public;
alter function public.crm_reason_closes(text)  set search_path = public;
alter function public.crm_ms_order()           set search_path = public;
