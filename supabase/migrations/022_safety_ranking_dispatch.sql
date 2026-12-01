-- ================================================================
-- Migration 022 — dispatchers can read the driver safety ranking (2026-12-01)
--
-- The ranking on the Reports page is for dispatch too. safety_events itself
-- stays admin only (migration 019): its rows carry free-text details, clips
-- and crash injuries. This function hands signed-in staff just the columns the
-- ranking needs.
--
-- Drug / alcohol entries never leave the admin pages: 49 CFR 382.405 limits
-- who may see them.
--
-- SECURITY DEFINER, so the caller check is inside. Postgres gives every new
-- function to PUBLIC and this project adds anon on top (see 018): if this is
-- ever dropped and recreated, repeat the REVOKE.
-- ================================================================
CREATE OR REPLACE FUNCTION public.safety_ranking()
RETURNS TABLE (
  id uuid, event_date date, driver_id uuid, driver_name text, vehicle_id uuid, truck_number text,
  category text, event_type text, severity text, action_taken text, status text, created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT e.id, e.event_date, e.driver_id, e.driver_name, e.vehicle_id, e.truck_number,
         e.category, e.event_type, e.severity, e.action_taken, e.status, e.created_at
  FROM public.safety_events e
  WHERE e.event_type !~* 'drug|alcohol'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.role IN ('admin', 'dispatcher')
        AND p.banned_at IS NULL
    )
  ORDER BY e.event_date DESC, e.created_at DESC
  LIMIT 1000;
$$;

REVOKE ALL ON FUNCTION public.safety_ranking() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.safety_ranking() TO authenticated;

-- VERIFY — anon false, authenticated true:
--   SELECT r, has_function_privilege(r, 'public.safety_ranking()', 'EXECUTE')
--   FROM unnest(ARRAY['anon','authenticated']) r;
-- ROLLBACK: DROP FUNCTION public.safety_ranking();
