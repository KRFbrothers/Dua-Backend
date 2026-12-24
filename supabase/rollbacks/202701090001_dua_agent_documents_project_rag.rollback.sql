-- Rollback for 202701090001_dua_agent_documents_project_rag.sql.
-- Drops the project RAG indexes and nullable project_id / file_path columns on dua_adk.dua_agent_documents.
-- Safe to run twice. Does not delete document rows or chunks.

begin;
set local lock_timeout = '10s';

do $$
begin
  if to_regclass('dua_adk.dua_agent_documents') is not null then
    drop index if exists dua_adk.ix_dua_agent_documents_owner_project_file;
    drop index if exists dua_adk.ix_dua_agent_documents_owner_project_id;

    alter table dua_adk.dua_agent_documents
      drop column if exists file_path,
      drop column if exists project_id;
  end if;
end $$;

commit;
