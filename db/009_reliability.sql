-- Production reliability: usage ledger, quotas, secret key ids, and row-level
-- security for a restricted tenant role.

create table platform.usage_events (
  id bigserial primary key,
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  meter text not null check (meter ~ '^[a-z][a-z0-9._-]{0,63}$'),
  quantity bigint not null check (quantity >= 0),
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index usage_events_meter_idx on platform.usage_events(workspace_id, meter, at desc);

create table platform.quotas (
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  meter text not null check (meter ~ '^[a-z][a-z0-9._-]{0,63}$'),
  period text not null check (period in ('day','month')),
  quota_limit bigint not null check (quota_limit >= 0),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, meter, period)
);

-- Which key encrypted a value, so a key can be rotated without a flag day.
-- Rows written before this migration have no key id and are tried against the
-- active key and then the previous keys.
alter table platform.secrets add column key_id text;

-- Row-level security. The platform's own connection (the table owner) is not
-- subject to these policies. A connection that runs as nextgent_tenant, or a
-- transaction that executes `set local role nextgent_tenant`, sees only the
-- workspace named in the nextgent.workspace_id setting, and nothing at all
-- when the setting is absent. Skipped when the migrating role cannot create
-- roles; the integration test fails loudly in that case.
do $$
declare t record;
begin
  if not exists (select 1 from pg_roles where rolname = 'nextgent_tenant') then
    begin
      create role nextgent_tenant nologin;
    exception when insufficient_privilege then
      raise notice 'cannot create role nextgent_tenant; RLS policies skipped';
      return;
    end;
  end if;
  grant usage on schema platform to nextgent_tenant;
  for t in
    select c.table_name from information_schema.columns c
      join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name
     where c.table_schema = 'platform' and c.column_name = 'workspace_id' and x.table_type = 'BASE TABLE'
  loop
    execute format('alter table platform.%I enable row level security', t.table_name);
    execute format('drop policy if exists tenant_isolation on platform.%I', t.table_name);
    execute format(
      'create policy tenant_isolation on platform.%I to nextgent_tenant
         using (workspace_id = nullif(current_setting(''nextgent.workspace_id'', true), '''')::uuid)
         with check (workspace_id = nullif(current_setting(''nextgent.workspace_id'', true), '''')::uuid)',
      t.table_name);
    execute format('grant select, insert, update, delete on platform.%I to nextgent_tenant', t.table_name);
  end loop;
  grant usage, select on all sequences in schema platform to nextgent_tenant;
end $$;
