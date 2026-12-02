create table platform.devices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  registered_by uuid not null references platform.users(id) on delete cascade,
  label text not null check (length(label) between 1 and 80),
  kind text not null check (kind in ('device', 'agent')),
  secret_hash text not null unique,
  capabilities text[] not null default '{}',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

create index devices_workspace_idx on platform.devices (workspace_id);

create table platform.agent_read_tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  device_id uuid not null references platform.devices(id) on delete cascade,
  capability text not null,
  status text not null check (status in ('completed', 'failed')),
  created_at timestamptz not null default now()
);

create index agent_read_tasks_workspace_idx
  on platform.agent_read_tasks (workspace_id, created_at desc);
