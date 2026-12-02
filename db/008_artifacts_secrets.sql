create table platform.secrets (
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  name text not null check (name ~ '^[a-z][a-z0-9._-]{0,63}$'),
  ciphertext bytea not null,
  nonce bytea not null,
  tag bytea not null,
  updated_at timestamptz not null default now(),
  primary key (workspace_id,name)
);
create table platform.files (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  installation_id uuid references platform.installations(id) on delete set null,
  name text not null check (length(name) between 1 and 150),
  content bytea not null check (octet_length(content) <= 262144),
  sha256 text not null,
  created_at timestamptz not null default now()
);
create index files_workspace_idx on platform.files(workspace_id,created_at desc);
insert into platform.permissions(id,title,description,sensitive,public_safe) values
  ('files.read','Read application files','Read private files created by this application.',false,false),
  ('files.write','Store application files','Store private files owned by this application.',false,false);
