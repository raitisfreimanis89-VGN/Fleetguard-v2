-- ================================================================
-- Migration 035 — FleetGuard asks Samsara for violations (2026-12-30)
--
-- Samsara's webhook needs an account-wide admin. A read-only API token limited
-- to VGN's trucks does not, so samsara-poll reads Samsara's safety events every
-- 5 minutes and fills the same samsara_inbox. Nothing is texted without an admin.
--
-- The job proves itself with a random key made here: the key stays in Vault, and
-- samsara_config (no policy, not readable from the browser) keeps its hash.
-- Additive only. To stop:  select cron.unschedule('samsara-poll');
-- ================================================================

create extension if not exists pg_net with schema extensions;

alter table public.samsara_config
  add column if not exists poll_key_hash   text,
  add column if not exists polled_to       timestamptz,   -- start of the last complete round
  add column if not exists last_polled_at  timestamptz,
  add column if not exists last_poll_error text;

do $$
declare k text;
begin
  if not exists (select 1 from vault.secrets where name = 'samsara_poll_key') then
    k := encode(extensions.gen_random_bytes(32), 'hex');
    perform vault.create_secret(k, 'samsara_poll_key', 'pg_cron -> samsara-poll');
    update public.samsara_config set poll_key_hash = encode(extensions.digest(k, 'sha256'), 'hex') where id = 1;
  end if;
end $$;

-- First round: from the last violation that was still logged by hand (Dec 29, morning).
update public.samsara_config set polled_to = '2026-12-29 16:00+00' where id = 1 and polled_to is null;

select cron.schedule('samsara-poll', '*/5 * * * *', $cron$
  select net.http_post(
    url := 'https://tmpdsiuadafbkmldvlki.supabase.co/functions/v1/samsara-poll',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-poll-key', (select decrypted_secret from vault.decrypted_secrets where name = 'samsara_poll_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000)
$cron$);
