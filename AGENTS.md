# Guide for AI coding agents

FleetGuard is a fleet safety and compliance app that a trucking company uses every day. Read this before you change anything.

## This repository is public

Anyone can read the files, the full history, branch names, commit messages and pull requests. Never add:

- keys, tokens, passwords or `.env` files
- names, emails or phone numbers of real people
- real fleet records, exports, or screenshots that show them
- file paths or settings from someone's own computer

Use made-up names and 555 phone numbers in tests and examples. If a secret was ever committed, deleting it is not enough. Stop and tell the maintainer, because it has to be replaced.

The Supabase URL and anon key in the frontend are public by design. The database rules protect the data, so the service role key must never reach the browser.

## Branches and releases

- Work on `staging`. Never commit or push to `main`.
- A push to `main` deploys to the live site at once through `.github/workflows/deploy.yml` (GitHub Pages).
- To release, open a pull request from `staging` to `main`. The maintainer merges it.
- A scheduled job commits `data/fuel-price.json` to `main`. Merge `main` into `staging` before a release.
- `staging` has no site or database of its own. A page opened locally uses the live backend: it reads and changes real records, and its Send buttons text real people.
- The deploy publishes the repository root. A new top-level file becomes a public web page unless `deploy.yml` removes it.
- `index.html` loads its styles from `v2/css` and images from `v2/img`. They are live, not leftovers.

## Edge Functions

- Every function needs its own section in `supabase/config.toml` with `verify_jwt = false`. Drivers, cron jobs and webhooks have no Supabase login, so without it they get error 401.
- Add that section in the same commit as a new function. Keep `--no-verify-jwt` in the deploy command as a second safety.
- With that setting, Supabase does not check the caller. The function must do it before it uses the service role key: a shared secret, a driver session, or the role of the signed-in user.
- `track-view`, `va-collect`, `driver-apply` and the two sign-in functions, `driver-otp-request` and `driver-otp-verify`, are open to everyone on purpose. They must check and limit their input instead.
- Never run `supabase config push`. Settings missing from the file would overwrite the live ones with defaults, and the default allows public sign-up.
- Files in `supabase/functions/_shared/` are copied into each function when it is deployed. A change there reaches a function only when that function is deployed again, so list the affected functions in the pull request.
- Only the maintainer deploys, and only code that is committed. Otherwise the live code and the repository drift apart.

## Database

- Migrations are numbered files in `supabase/migrations/`. Take the next number, make the file safe to run twice, and never edit one that is already applied.
- Apply a migration before releasing frontend code that needs it.
- Use the helpers from `029_auth_hardening.sql` in row level security (RLS) rules. Both return false for a blocked account.
  - `is_staff()`: an active admin or dispatcher
  - `is_admin()`: an active admin
- Do not read `profiles.role` directly, and do not write rules that let in everyone or any signed-in account.
- Every new table needs RLS and explicit grants:

```sql
alter table public.example enable row level security;
revoke all on public.example from anon, authenticated;
grant select, insert, update, delete on public.example to authenticated;
drop policy if exists example_select_staff on public.example;
create policy example_select_staff on public.example
  for select to authenticated using (public.is_staff());
drop policy if exists example_write_admin on public.example;
create policy example_write_admin on public.example
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
```

- New database functions can be called by anyone by default. Revoke that, and grant only what is needed. A `security definer` function also needs a fixed `search_path`.

## Frontend

- Plain HTML, CSS and JavaScript. There is no build step.
- When you change a JS or CSS file, raise its `?v=` value in every page that loads it, for example `js/app.js?v=20261230m`. The format is the date plus a letter. Without it, browsers and the CDN keep serving the old file. If a file has no `?v=` yet, add one.
- Never `await` a Supabase call inside the `onAuthStateChange` callback. It freezes the page.

## Text messages

- These functions can text real people: `driver-apply`, `driver-inspection`, `driver-otp-request`, `driver-send-link`, `driver-send-pm`, `inbound-sms`, `pti-queue`, `samsara-inbox`, `samsara-poll` and `send-reminders`.
- Never call them on the live project while testing, and never call the SMS bot's `/send` address. The tests use a pretend database and a pretend bot.
- `broadcast-sms` sends nothing itself. It returns the list of people to text, and some of its actions change live drivers, trucks and phone numbers. Do not call it on the live project while testing either.
- Keep a text to 153 characters without emoji or curly quotes. Google Voice splits or drops anything longer.
- Code that sends needs a limit and protection against sending the same text twice, also when it retries.

## Before every commit

1. Run the offline tests (Node 24). They send nothing:

   ```
   node --test "supabase/tests/**/*.test.mjs"
   node supabase/tests/crm/driver-apply-test.mjs supabase/functions/driver-apply/index.ts
   ```

   The `.sql` tests run against the live database inside a transaction that cancels itself. Leave those to the maintainer.
2. Read your own diff and look for private data and missing `?v=` changes.
3. Run `/team-review diff` for a second opinion, with names and real records removed first. Check each finding against the code before you act on it.
4. Show the maintainer the diff and the review result, and wait for an OK.
