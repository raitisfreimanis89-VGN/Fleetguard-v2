# CRM acceptance tests

Every SQL file here runs inside **one transaction that cancels itself**: it ends
with `raise exception 'RESULT …'`, so nothing it creates is kept. Run them in the
Supabase SQL editor (or any SQL client as the `postgres` role) against the live
project, and read the counts in the error message. Sequences are not rolled back:
afterwards, while the CRM still has no real applications, reset numbering with
`select setval('public.crm_app_seq', 1000);` (the `crm-golive-cleanup.sql` rule).

| File | Covers (04_ACCEPTANCE.md) | Last result |
|---|---|---|
| `acceptance-core.sql` | First demo 2–6, P9 identity, report fixture (losses, conversion, waiting, sources, after a return), M3 | 21/21, 2026-12-04 |
| `acceptance-pipeline.sql` | P1–P7 and dispatcher access | 21/21, 2026-12-04 |
| `acceptance-outreach-meta.sql` | P8 suppression, outreach rules, M1–M4, access | 42/42, 2026-12-04 |
| `migration-check-real-leads.sql` | All real website leads through intake, jobs and reports | 0 errors, 2026-12-04 |
| `rollback-rehearsal.sql` | `supabase/ops/crm-phase5-rollback.sql`, then Phase 2–4 still work | 5/5 |
| `driver-apply-test.mjs` | The public form handler with a fake database and fake SMS bot: `node supabase/tests/crm/driver-apply-test.mjs supabase/functions/driver-apply/index.ts` | 12/12 |

The tests sign in as Carl, Ray, an admin and an ordinary dispatcher by setting
`request.jwt.claims` and `set local role authenticated`, so row security and the
`crm_require()` checks run exactly as they do for the real people.

## Screen harness (no network)

`harness/` serves the real `index.html`, `js/app.js` and `js/crm.js` with an
in-memory stand-in for Supabase (fictional TEST drivers, nothing leaves the PC):

    node supabase/tests/crm/harness/harness-server.js
    # then open http://localhost:4341/?as=admin   (or carl | ray | disp)

`window.__fakeReset()` in the browser console restores the fictional data.
The Driver Leads analytics panel shows an error in the harness only, because the
stand-in does not serve analytics numbers.
