-- Physical execution: action-bound dispatch to paired executor devices and
-- signed receipts that carry post-action evidence.

alter table platform.tasks drop constraint tasks_kind_check;
alter table platform.tasks add constraint tasks_kind_check
  check (kind in ('notification', 'agent_read', 'runtime', 'physical_action'));

create table platform.physical_actions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  task_id uuid not null unique references platform.tasks(id) on delete cascade,
  device_id uuid not null references platform.devices(id) on delete cascade,
  action text not null,
  params jsonb not null,
  input_hash text not null,
  nonce text not null,
  state text not null default 'dispatched'
    check (state in ('dispatched', 'leased', 'succeeded', 'failed', 'expired', 'cancelled')),
  expires_at timestamptz not null,
  leased_at timestamptz,
  created_at timestamptz not null default now()
);
create index physical_actions_device_idx on platform.physical_actions(device_id, state, created_at);

create table platform.action_receipts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  action_id uuid not null unique references platform.physical_actions(id) on delete cascade,
  outcome text not null check (outcome in ('succeeded', 'failed')),
  evidence_kind text not null,
  evidence_sha256 text not null check (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_summary text,
  evidence_file_id uuid references platform.files(id) on delete set null,
  observed_at timestamptz not null,
  signature text not null,
  late boolean not null default false,
  received_at timestamptz not null default now()
);

select platform.protect_tenant_table(t) from unnest(array['physical_actions','action_receipts']) as t;
