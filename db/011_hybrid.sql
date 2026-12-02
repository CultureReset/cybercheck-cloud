-- Hybrid operation: device pairing, an authoritative per-workspace change log,
-- offline replay with conflicts, and revocation propagation.

-- Applies the tenant policy used by 009 to a table created later. Safe to call
-- repeatedly; does nothing when the restricted role could not be created.
create function platform.protect_tenant_table(table_name text) returns void
language plpgsql as $$
begin
  if not exists (select 1 from pg_roles where rolname = 'nextgent_tenant') then return; end if;
  execute format('alter table platform.%I enable row level security', table_name);
  execute format('drop policy if exists tenant_isolation on platform.%I', table_name);
  execute format(
    'create policy tenant_isolation on platform.%I to nextgent_tenant
       using (workspace_id = nullif(current_setting(''nextgent.workspace_id'', true), '''')::uuid)
       with check (workspace_id = nullif(current_setting(''nextgent.workspace_id'', true), '''')::uuid)', table_name);
  execute format('grant select, insert, update, delete on platform.%I to nextgent_tenant', table_name);
  execute 'grant usage, select on all sequences in schema platform to nextgent_tenant';
end $$;

alter table platform.devices drop constraint devices_kind_check;
alter table platform.devices add constraint devices_kind_check check (kind in ('device', 'agent', 'executor'));
-- An executor proves its receipts with an Ed25519 key it generated; the private half never leaves it.
alter table platform.devices add column public_key text;

create table platform.pairing_codes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  created_by uuid not null references platform.users(id) on delete cascade,
  code_hash text not null unique,
  label text not null check (length(label) between 1 and 80),
  kind text not null check (kind in ('device', 'executor')),
  capabilities text[] not null default '{}',
  expires_at timestamptz not null,
  used_at timestamptz,
  device_id uuid references platform.devices(id) on delete set null,
  created_at timestamptz not null default now()
);

-- The workspace's authoritative record of every synced change, in the order the
-- server accepted them. seq is dense per workspace.
create table platform.change_log (
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  seq bigint not null,
  entity text not null check (entity ~ '^[a-z][a-z0-9._-]{0,63}$'),
  entity_id text not null check (length(entity_id) between 1 and 128),
  op text not null check (op in ('upsert', 'delete')),
  version bigint not null,
  payload jsonb,
  origin_device uuid references platform.devices(id) on delete set null,
  op_id uuid,
  at timestamptz not null default now(),
  primary key (workspace_id, seq)
);
create unique index change_log_op_idx on platform.change_log(workspace_id, op_id) where op_id is not null;

-- Current state per record: the version a device must have seen to change it.
create table platform.sync_records (
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  entity text not null,
  entity_id text not null,
  version bigint not null,
  deleted boolean not null default false,
  payload jsonb,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, entity, entity_id)
);

create table platform.sync_conflicts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  device_id uuid references platform.devices(id) on delete set null,
  op_id uuid not null,
  entity text not null,
  entity_id text not null,
  base_version bigint not null,
  server_version bigint not null,
  attempted jsonb,
  at timestamptz not null default now()
);
create index sync_conflicts_workspace_idx on platform.sync_conflicts(workspace_id, at desc);

select platform.protect_tenant_table(t) from unnest(array['pairing_codes','change_log','sync_records','sync_conflicts']) as t;
