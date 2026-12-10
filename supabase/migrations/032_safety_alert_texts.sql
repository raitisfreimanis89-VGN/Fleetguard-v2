-- ================================================================
-- Migration 032 — violation texts in the SMS log (2026-12-10)
--
-- The safety manager texts a driver after a Samsara violation (stop sign,
-- red light, speeding) and asks him to reply "OK". Those texts are now
-- logged in sms_notifications as reminder_type 'safety_alert', so that
-- inbound-sms can match the driver's OK to the violation text instead of
-- to his latest brake / tyre / yard reminder (which it used to mark as
-- confirmed, then ask him to "text back DONE once the work is finished").
--
-- 1. Allow 'safety_alert' in the reminder_type CHECK.
-- 2. Keep safety alerts out of the one-per-truck-per-day dedup index: that
--    index exists to stop duplicate automatic reminders, and a driver can
--    earn two violations in one day (it happened on 2026-12-08).
--
-- Nothing else reads the new type: send-reminders filters by its own four
-- types and only it creates escalation rows, so a safety alert never
-- escalates to a dispatcher.
-- ================================================================

ALTER TABLE sms_notifications DROP CONSTRAINT IF EXISTS sms_notifications_reminder_type_check;
ALTER TABLE sms_notifications ADD CONSTRAINT sms_notifications_reminder_type_check
  CHECK (reminder_type = ANY (ARRAY['dot_inspection','brake_service','pm_service','tyre_check','safety_alert']));

-- Build the narrower index first, then swap names, so there is no moment
-- without a dedup guard on the automatic reminders.
CREATE UNIQUE INDEX IF NOT EXISTS ux_sms_reminder_dedup_v2
  ON sms_notifications (vehicle_id, reminder_type, cst_day(created_at))
  WHERE reminder_type IS NOT NULL
    AND reminder_type <> 'safety_alert'
    AND created_at > '2026-08-18 21:09:12.044177+00'::timestamptz;
DROP INDEX IF EXISTS ux_sms_reminder_dedup;
ALTER INDEX ux_sms_reminder_dedup_v2 RENAME TO ux_sms_reminder_dedup;
