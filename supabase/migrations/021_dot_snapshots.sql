-- ================================================================
-- Migration 021 — a DOT inspection outlives its truck and driver (2026-12-01)
--
-- dot_inspections only pointed at the truck and the driver. Deleting a truck
-- (rentals go back all the time) deleted its inspections, and deleting a
-- driver left rows with nobody's name on them. Both now keep their own copy.
--
-- Additive: two nullable text columns, plus a backfill that only fills blanks.
-- truck_number is the truck on the day. It is left blank on older rows, where
-- the truck row may have been renumbered since and the number would be a guess.
-- ================================================================
ALTER TABLE dot_inspections
  ADD COLUMN IF NOT EXISTS driver_name  text,
  ADD COLUMN IF NOT EXISTS truck_number text;

COMMENT ON COLUMN dot_inspections.driver_name  IS 'Copy of the driver''s name; survives the driver being deleted.';
COMMENT ON COLUMN dot_inspections.truck_number IS 'Truck on the day, when known; survives the truck being deleted or renumbered.';

-- Linked rows: the driver's own name.
UPDATE dot_inspections x SET driver_name = d.name
  FROM drivers d WHERE d.id = x.driver_id AND x.driver_name IS NULL;

-- Former drivers: the name sits at the front of the notes, as
-- "Driver: X", "Driver: X | issue" or "Driver: X (not in system). issue".
UPDATE dot_inspections
   SET driver_name = nullif(btrim(substring(notes from '^Driver:\s*([^|(]+)')), '')
 WHERE driver_name IS NULL AND notes ~ '^Driver:';
