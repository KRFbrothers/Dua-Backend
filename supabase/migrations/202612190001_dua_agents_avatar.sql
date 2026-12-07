-- Agent avatars (owner decision 2026-12-07: every agent has its own avatar).
--
-- Adds `dua_agents.avatar`, one nullable text value:
--   - null: no avatar chosen, the app draws the generated one (colour from the id, robot or initials).
--   - 'look:<part>.<part>...': a character look the app draws from its own parts (preset, mood, background,
--     headwear, eyewear, handheld item), for example 'look:designer.smile.pink.beret.none.palette'.
--   - 'data:image/(jpeg|png|webp);base64,...': a small picture the app shrank before sending.
-- The API validates the shape (`parseAgentAvatar` in agents-skills.mjs); the check below is only the
-- size guard (30000 characters, about 22 KB of image).
--
-- No RLS change: the avatar is part of the agent row, so who sees and edits it is exactly who sees and
-- edits the agent (owner rows, team agents read only through the API, Dua AI by DUA_AI_OWNER_USER_ID).
--
-- Idempotent: the column and check are added only if missing.
--
-- Rollback: `supabase/rollbacks/202612190001_dua_agents_avatar.rollback.sql`.

begin;

alter table public.dua_agents add column if not exists avatar text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'dua_agents_avatar_check' and conrelid = 'public.dua_agents'::regclass
  ) then
    alter table public.dua_agents
      add constraint dua_agents_avatar_check check (avatar is null or char_length(avatar) <= 30000);
  end if;
end $$;

commit;
