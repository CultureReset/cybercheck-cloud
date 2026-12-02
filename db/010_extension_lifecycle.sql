-- Extension lifecycle: signed releases and operator-confirmed destructive migrations.

-- Ed25519 public keys a publisher has registered. Registration is an operator
-- act (bin/publisher-key.mjs); there is deliberately no HTTP route that adds one.
create table platform.publisher_keys (
  publisher  platform.contract_id not null,
  key_id     text not null check (key_id ~ '^[a-f0-9]{16}$'),
  public_pem text not null,
  added_at   timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (publisher, key_id)
);

alter table platform.app_versions
  add column signature text,
  add column signing_key_id text;

-- A version that omits a column its predecessor had retires it: the data stays
-- in the table, the platform stops exposing it to new versions, and a pinned
-- older version keeps working until it is upgraded.
alter table platform.provisioned_tables
  add column retired_columns jsonb not null default '{}'::jsonb;

-- What an operator destroyed, when, and where the archive of it went.
create table platform.destructive_migrations (
  id            bigserial primary key,
  namespace     text not null,
  logical_name  text not null,
  column_name   text not null,
  archive_table text not null,
  rows_archived bigint not null,
  confirmed_by  text not null,
  at            timestamptz not null default now()
);
