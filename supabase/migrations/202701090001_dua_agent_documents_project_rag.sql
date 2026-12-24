-- Project-scoped Agent document RAG metadata on dua_adk.dua_agent_documents.
-- Adds nullable project_id and file_path columns plus owner/project lookup indexes.
-- Safe to run when dua_adk.dua_agent_documents already exists (fresh init-db creates the columns directly).
-- Rollback: supabase/rollbacks/202701090001_dua_agent_documents_project_rag.rollback.sql

begin;
set local lock_timeout = '10s';

do $$
begin
  if to_regclass('dua_adk.dua_agent_documents') is not null then
    alter table dua_adk.dua_agent_documents
      add column if not exists project_id varchar(100),
      add column if not exists file_path varchar(256);

    create index if not exists ix_dua_agent_documents_owner_project_id
      on dua_adk.dua_agent_documents (owner, project_id);

    create index if not exists ix_dua_agent_documents_owner_project_file
      on dua_adk.dua_agent_documents (owner, project_id, file_path)
      where file_path is not null;
  end if;
end $$;

commit;
