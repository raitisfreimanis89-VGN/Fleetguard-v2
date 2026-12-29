-- Migration 034 — Samsara speeding alerts from 10 mph over (2026-12-29)
-- The owner's decision: 10+ mph over the limit, not 15+. In the safety log
-- 15+ over stays "critical" (a serious CDL violation), 10 to 14 is "major".
alter table public.samsara_config alter column min_over_mph set default 10;
update public.samsara_config set min_over_mph = 10 where id = 1;
