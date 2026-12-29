-- ================================================================
-- Migration 038 — automatic violation texts (2026-12-30)
--
-- An admin can switch a violation type to automatic on the Safety log page.
-- samsara-poll then sends the approved wording itself, within the limits in
-- _shared/samsara.ts (AUTO). Every switch is off until an admin turns it on.
--
-- auto_on: {"speeding": {"since": ..., "by": <user id>, "email": ...}}. Only
-- alerts that came in after `since` are sent. No key = off.
-- To stop everything:  update samsara_config set auto_on = '{}' where id = 1;
-- Additive only.
-- ================================================================
alter table public.samsara_config
  add column if not exists auto_on   jsonb not null default '{}'::jsonb,
  add column if not exists auto_note text;                 -- why automatic texts are waiting, if they are
alter table public.samsara_inbox
  add column if not exists auto boolean not null default false;   -- sent without a press
