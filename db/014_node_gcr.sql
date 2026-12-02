-- NODE and GCR: map a tenant named by an external identity provider's token
-- (for example a GCR business) to the one workspace that serves it.

create table platform.external_tenants (
  issuer text not null,
  tenant_ref text not null check (length(tenant_ref) between 1 and 200),
  workspace_id uuid not null references platform.workspaces(id) on delete cascade,
  linked_by uuid not null references platform.users(id) on delete cascade,
  linked_at timestamptz not null default now(),
  primary key (issuer, tenant_ref),
  -- A workspace serves one tenant per issuer, so a token can never resolve to two workspaces.
  unique (workspace_id, issuer)
);

select platform.protect_tenant_table('external_tenants');
