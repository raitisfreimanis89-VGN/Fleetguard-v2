-- ================================================================
-- Migration 039 — drowsy, phone and seat belt alerts (2026-12-30)
--
-- They wait on the Safety log page until an admin called the driver or said the
-- camera was wrong. They are never texted: samsara_inbox_never_texted makes the
-- database itself refuse it, whatever the code does.
--
-- Starts switched OFF (calls_on). Run this BEFORE deploying samsara-poll: the
-- function reads the new columns.
-- Rollback: set calls_on = false. Nothing else needs to be undone.
-- ================================================================
alter table public.samsara_inbox drop constraint if exists samsara_inbox_kind_check;
alter table public.samsara_inbox add constraint samsara_inbox_kind_check
  check (kind in ('speeding','rolling_stop','red_light','drowsy','phone','seat_belt','other'));

alter table public.samsara_inbox drop constraint if exists samsara_inbox_never_texted;
alter table public.samsara_inbox add constraint samsara_inbox_never_texted
  check (kind not in ('drowsy','phone','seat_belt') or (status in ('new','logged','skipped') and parts_sent = 0 and not auto));

alter table public.samsara_config
  add column if not exists calls_on        boolean not null default false,
  add column if not exists calls_polled_to timestamptz,   -- start of the last complete round
  add column if not exists calls_error     text;
