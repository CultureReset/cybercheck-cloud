create table platform.tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  installation_id uuid references platform.installations(id) on delete cascade,
  requested_by uuid references platform.users(id) on delete set null,
  kind text not null check (kind in ('notification', 'agent_read', 'runtime')),
  input jsonb not null,
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  state text not null default 'queued'
    check (state in ('awaiting_approval','queued','running','waiting_external','completed','failed','cancelled','uncertain')),
  run_at timestamptz not null default now(),
  attempts integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 10),
  lease_token uuid,
  lease_until timestamptz,
  external_id text,
  result jsonb,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(workspace_id, idempotency_key)
);
create index tasks_pending_idx on platform.tasks(run_at) where state in ('queued','waiting_external','running');
create table platform.task_history (
  id bigserial primary key,
  task_id uuid not null references platform.tasks(id) on delete cascade,
  state text not null,
  at timestamptz not null default now(),
  detail jsonb not null default '{}'
);
create table platform.notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  task_id uuid not null references platform.tasks(id) on delete cascade unique,
  installation_id uuid references platform.installations(id) on delete set null,
  title text not null,
  body text not null,
  created_at timestamptz not null default now()
);
create table platform.notification_reads (
  notification_id uuid not null references platform.notifications(id) on delete cascade,
  user_id uuid not null references platform.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notification_id, user_id)
);

alter table platform.event_outbox add column expanded_at timestamptz;
create table platform.event_deliveries (
  id bigserial primary key,
  event_id bigint not null references platform.event_outbox(id) on delete cascade,
  installation_id uuid not null references platform.installations(id) on delete cascade,
  state text not null default 'queued' check (state in ('queued','running','delivered','failed','cancelled')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  delivered_at timestamptz,
  unique (event_id, installation_id)
);
create index event_deliveries_pending_idx on platform.event_deliveries(next_attempt_at)
  where state in ('queued','running');
insert into platform.permissions (id, title, description, sensitive, public_safe)
values
  ('tasks.schedule', 'Schedule app reminders', 'Schedule notifications owned by this application.', false, false),
  ('notifications.create', 'Create workspace notifications', 'Create notifications visible to this workspace.', false, false);
