-- 043_dispatcher_copy.sql: a dispatcher can get the same text as their driver.
--
-- When this switch is on, every reminder (tire/PTI, brake, yard) and every PTI link
-- the bot sends to a driver is sent to that truck's dispatcher right after, word for
-- word. Sign-in codes are never copied. Off for everyone by default; who has it on
-- is data, set by hand, and not part of this public repo.
-- Safe to re-run. The table is admin-only already (006).
alter table public.dispatcher_phones
  add column if not exists copy_driver_texts boolean not null default false;
comment on column public.dispatcher_phones.copy_driver_texts is
  'Send this dispatcher the same reminder / PTI link text right after their driver gets it.';
