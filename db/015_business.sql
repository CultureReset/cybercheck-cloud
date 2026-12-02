-- Business services: outbound messages (SMS, email, push), plans and
-- entitlements, and revocable calendar feeds.

alter table platform.tasks drop constraint tasks_kind_check;
alter table platform.tasks add constraint tasks_kind_check
  check (kind in ('notification', 'agent_read', 'runtime', 'physical_action', 'message'));

-- Addresses that must not be messaged on a channel type. Stored as a hash so the
-- list itself is not a directory of contacts.
create table platform.message_suppressions (
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  channel_type text not null check (channel_type in ('sms', 'email', 'push')),
  address_hash text not null,
  reason text not null default 'opt_out' check (reason in ('opt_out', 'bounce', 'manual')),
  created_by uuid references platform.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, channel_type, address_hash)
);

-- Plans are operator-defined and global; a subscription ties one workspace to one plan.
create table platform.plans (
  id text primary key check (id ~ '^[a-z][a-z0-9_-]{0,39}$'),
  name text not null,
  entitlements jsonb not null default '{"features":[],"limits":[]}'::jsonb,
  created_at timestamptz not null default now()
);
create table platform.subscriptions (
  workspace_id uuid primary key references platform.workspaces(id) on delete cascade,
  plan_id text not null references platform.plans(id),
  status text not null check (status in ('active', 'trialing', 'past_due', 'canceled')),
  period_end timestamptz,
  external_ref text,
  updated_at timestamptz not null default now()
);
create table platform.billing_events (
  event_id text primary key,
  received_at timestamptz not null default now()
);

create table platform.calendar_feeds (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  created_by uuid not null references platform.users(id) on delete cascade,
  token_hash text not null unique,
  label text not null check (length(label) between 1 and 80),
  namespace text not null,
  table_name text not null,
  mapping jsonb not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

select platform.protect_tenant_table(t) from unnest(array['message_suppressions', 'subscriptions', 'calendar_feeds']) as t;
