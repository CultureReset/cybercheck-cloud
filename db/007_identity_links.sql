create table platform.external_identities (
  issuer text not null,
  subject text not null,
  user_id uuid not null references platform.users(id) on delete cascade,
  linked_at timestamptz not null default now(),
  primary key (issuer,subject),
  unique(user_id,issuer)
);
