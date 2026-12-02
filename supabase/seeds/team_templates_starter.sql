-- Starter rows for public.dua_team_templates (migration 202612090001). Optional, owner applies by hand.
--
-- Not a migration: it only inserts or refreshes template rows, it never changes the schema.
-- Paste into the Supabase SQL Editor AFTER the migration and AFTER supabase/seeds/agent_catalog_starter.sql:
-- every agent slug below is a row of that seed, and POST /api/teams refuses a template whose agent is
-- missing from dua_agent_catalog. Safe to run again: each row upserts on slug.
-- Undo: delete from public.dua_team_templates where slug in (...the slugs below...);

begin;

insert into public.dua_team_templates (slug, name, description, category, tags, agent_slugs, sort_order) values
('launch-crew', 'Launch crew', 'Plan a product or feature launch: the plan, the posts that announce it, and a critical look at the screens.', 'marketing', array['launch', 'product'], array['launch-planner', 'post-writer', 'ui-critic'], 10),
('build-squad', 'Build squad', 'Ship Android and backend changes: code review, Kotlin and Compose help, and Postgres queries.', 'engineering', array['code', 'android', 'sql'], array['code-reviewer', 'android-helper', 'sql-helper'], 20),
('study-circle', 'Study circle', 'Learn something together: a patient tutor, a researcher for sources, and a planner for study time.', 'education', array['study', 'learning'], array['study-tutor', 'research-assistant', 'daily-planner'], 30),
('money-check', 'Money check', 'Look at spending and savings with a budget coach and a researcher for prices and options.', 'finance', array['budget', 'money'], array['budget-coach', 'research-assistant'], 40),
('team-sync', 'Team sync', 'Run a small team: meeting notes into action items, and a realistic plan for the day.', 'productivity', array['meetings', 'planning'], array['meeting-summarizer', 'daily-planner'], 50),
('sales-desk', 'Sales desk', 'Write better outreach: email coaching, posts, and research on the people and companies you contact.', 'sales', array['sales', 'outreach'], array['sales-email-coach', 'post-writer', 'research-assistant'], 60)
on conflict (slug) do update set
  name = excluded.name, description = excluded.description, category = excluded.category,
  tags = excluded.tags, agent_slugs = excluded.agent_slugs, sort_order = excluded.sort_order, updated_at = now();

commit;
