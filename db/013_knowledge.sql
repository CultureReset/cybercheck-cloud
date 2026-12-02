-- Knowledge and memory: recorded consent for the accounts a workspace lets an
-- index read, and a tenant-scoped memory store with full-text search.

create table platform.knowledge_sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  connector_id text not null check (connector_id ~ '^[a-z][a-z0-9_-]{0,39}$'),
  account_ref text not null check (length(account_ref) between 1 and 200),
  description text check (length(description) <= 500),
  consented_by uuid not null references platform.users(id) on delete cascade,
  consented_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid references platform.users(id) on delete set null
);
-- One live consent per connector and account.
create unique index knowledge_sources_live_idx on platform.knowledge_sources(workspace_id, connector_id, account_ref)
  where revoked_at is null;

create table platform.memories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  owner_user_id uuid references platform.users(id) on delete cascade,
  scope text not null check (scope in ('workspace', 'user')),
  title text not null check (length(title) between 1 and 200),
  content text not null check (length(content) between 1 and 8000),
  tags text[] not null default '{}',
  source text check (length(source) <= 200),
  created_at timestamptz not null default now(),
  search tsvector generated always as (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(content, '')), 'B')
  ) stored,
  -- A personal memory has an owner; a shared one is not attributed to a person who may later leave.
  constraint memory_scope_owner check ((scope = 'user') = (owner_user_id is not null))
);
create index memories_search_idx on platform.memories using gin (search);
create index memories_workspace_idx on platform.memories(workspace_id, created_at desc);

select platform.protect_tenant_table(t) from unnest(array['knowledge_sources', 'memories']) as t;
