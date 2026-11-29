-- Session-integrity columns for ab_visitors (audit 2026-11-29).
--
-- ab_visitors held ~10x the real ad funnel: the server records an impression on every
-- request to the page route, so reloads and in-app re-entries each minted a "session".
-- `bootstrap` marks the one real landing; summaries must filter on it.
--
-- `is_bot` flags crawlers that carry a believable user agent, so they are recorded but
-- never averaged into human numbers.
--
-- `active_ms` is accumulated visible time. `stay_time` stays the max for continuity, but
-- it is not a duration: the old tracker only wrote on visibilitychange/beforeunload, so a
-- page opened and closed without a usable render still landed stay_time = 0.
--
-- `cta` names the control tapped (dock | engine_scroll | amount), replacing the
-- English-only "donate" text match that never matched the Portuguese dock button.

alter table public.ab_visitors add column if not exists bootstrap boolean not null default false;
alter table public.ab_visitors add column if not exists nav_type text;
alter table public.ab_visitors add column if not exists is_bot boolean not null default false;
alter table public.ab_visitors add column if not exists active_ms integer not null default 0;
alter table public.ab_visitors add column if not exists cta text;

create index if not exists ab_visitors_campaign_bootstrap_idx
  on public.ab_visitors (campaign_slug, created_at desc)
  where bootstrap and not is_bot;
