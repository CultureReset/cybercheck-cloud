// App-owned data.
//
// An app declares tables; the platform creates them. The app never holds DDL
// rights and never learns the physical table name, so the only way it can reach
// a row is through a query this file builds — and every one of those is scoped
// to the workspace the caller's token was minted for.

import { createHash } from 'node:crypto';
import { q, one, tx } from './db.js';
import { badRequest, notFound, forbidden } from './errors.js';

const TYPES = {
  text: 'text', integer: 'integer', number: 'numeric', money: 'numeric(12,2)',
  boolean: 'boolean', date: 'date', timestamp: 'timestamptz', json: 'jsonb', uuid: 'uuid',
};

// Every identifier reaching DDL passes through here. The manifest schema
// already constrains these, but a validator that is bypassed once should not
// also be the only thing standing between a manifest and `drop table`.
const SAFE = /^[a-z][a-z0-9_]{0,39}$/;
function identifier(value, what) {
  if (typeof value !== 'string' || !SAFE.test(value)) {
    throw badRequest(`unsafe ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

const systemColumns = ['id', 'workspace_id', 'installation_id', 'created_at', 'updated_at'];
const projection = columns => columns
  ? [...systemColumns, ...columns.map(name => identifier(name, 'column'))].map(name => `"${name}"`).join(', ')
  : '*';
const allowedColumn = (columns, declared, name) => Object.hasOwn(columns, name) && (!declared || declared.includes(name));
const indexName = (table, columns) =>
  'appdata_' + createHash('sha256').update(JSON.stringify([table, columns])).digest('hex').slice(0, 40);

function physicalName(namespace, table) {
  const name = `${identifier(namespace, 'namespace')}__${identifier(table, 'table name')}`;
  if (namespace.endsWith('_') || table.startsWith('_') || name.length > 63) {
    throw badRequest('Ambiguous or too long physical table name');
  }
  return name;
}

export async function provisionTables({ appRowId, namespace, tables }, db) {
  identifier(namespace, 'namespace');
  for (const [logical, def] of Object.entries(tables)) {
    const physical = physicalName(namespace, logical);
    const provisioned = await db.one(
      'select app_row_id, columns, retired_columns, public_access from platform.provisioned_tables where namespace = $1 and logical_name = $2',
      [namespace, logical]
    );
    if (provisioned && provisioned.app_row_id !== appRowId) throw badRequest('Table namespace is already owned');
    const columns = {};
    const retired = { ...(provisioned?.retired_columns ?? {}) };
    const parts = [
      'id uuid primary key default gen_random_uuid()',
      'workspace_id uuid not null references platform.workspaces (id) on delete cascade',
      'installation_id uuid references platform.installations (id) on delete set null',
    ];

    for (const [name, spec] of Object.entries(def.columns)) {
      identifier(name, 'column name');
      if (systemColumns.includes(name)) {
        throw badRequest(`column "${name}" is reserved by the platform`);
      }
      const type = TYPES[spec.type];
      if (!type) throw badRequest(`unknown column type: ${spec.type}`);
      let part = `"${name}" ${type}`;
      if (spec.required) part += ' not null';
      if (spec.default !== undefined) part += ` default ${literal(spec.default, spec.type)}`;
      parts.push(part);
      columns[name] = spec;
    }

    parts.push('created_at timestamptz not null default now()');
    parts.push('updated_at timestamptz not null default now()');

    if (provisioned) {
      for (const [column, old] of Object.entries(provisioned.columns)) {
        const current = columns[column];
        if (!current) {
          // Omitting a column retires it. The data stays and a pinned older
          // version can still use it; a NOT NULL column stops blocking inserts.
          retired[column] = old;
          if (old.required) await db.q(`alter table appdata."${physical}" alter column "${column}" drop not null`);
          continue;
        }
        if (current.type !== old.type || Boolean(current.required) !== Boolean(old.required)) {
          throw badRequest(`Existing column "${column}" must retain its type and required setting`);
        }
      }
      for (const [column, spec] of Object.entries(columns)) {
        if (!Object.hasOwn(retired, column)) continue;
        if (retired[column].type !== spec.type) throw badRequest(`Retired column "${column}" can only return with its original type`);
        if (spec.required) throw badRequest('A retired column can only return as optional');
        delete retired[column];
        provisioned.columns[column] = spec;   // already physical; skip the add below
      }
      if (provisioned.public_access !== (def.public ?? 'none')) {
        throw badRequest('An existing table must retain its public access setting');
      }
      for (const [column, spec] of Object.entries(columns)) {
        if (Object.hasOwn(provisioned.columns, column)) continue;
        if (spec.required) throw badRequest('New columns on existing tables must be optional');
        await db.q(`alter table appdata."${physical}" add column "${column}" ${TYPES[spec.type]}`);
      }
    }
    await db.q(`create table if not exists appdata."${physical}" (${parts.join(', ')})`);
    await db.q(`create index if not exists "${indexName(physical, [])}" on appdata."${physical}" (workspace_id)`);

    for (const cols of def.indexes ?? []) {
      const names = cols.map(c => `"${identifier(c, 'index column')}"`).join(', ');
      await db.q(
        `create index if not exists "${indexName(physical, cols)}" on appdata."${physical}" (workspace_id, ${names})`
      );
    }

    await db.q(
      `insert into platform.provisioned_tables
         (app_row_id, namespace, logical_name, physical_name, columns, public_access, retired_columns)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (namespace, logical_name)
         do update set columns = excluded.columns, public_access = excluded.public_access,
                       retired_columns = excluded.retired_columns`,
      [appRowId, namespace, logical, physical, JSON.stringify(columns), def.public ?? 'none', JSON.stringify(retired)]
    );
  }
}

function literal(value, type) {
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'integer' || type === 'number' || type === 'money') return String(Number(value));
  if (type === 'json') return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Resolves the table an app is asking for, and refuses if it is not that app's.
// An app naming another app's namespace gets a 404, not another app's rows.
async function resolve(namespace, logical, { anonymous = false, action = 'read' } = {}) {
  const row = await one(
    'select * from platform.provisioned_tables where namespace = $1 and logical_name = $2',
    [namespace, logical]
  );
  if (!row) throw notFound(`no such table: ${logical}`);
  // A retired column is still readable by a pinned version that declares it.
  row.columns = { ...row.retired_columns, ...row.columns };

  // A public surface runs for whoever loads the page. It gets exactly what the
  // manifest said a stranger may do, which is nothing unless stated.
  if (anonymous) {
    const allowed = row.public_access.split('-');
    const permitted = action === 'append' ? allowed.includes('append') : allowed.includes('read');
    if (!permitted) {
      throw forbidden(`"${logical}" does not allow public ${action}`, { table: logical, public_access: row.public_access });
    }
  }
  return row;
}

export async function select({ namespace, table, workspaceId, where = {}, limit = 100, offset = 0, orderBy = 'created_at desc', anonymous = false, declaredColumns }) {
  const meta = await resolve(namespace, table, { anonymous, action: 'read' });
  const columns = meta.columns;
  const clauses = ['workspace_id = $1'];
  const params = [workspaceId];

  for (const [key, value] of Object.entries(where)) {
    if (!allowedColumn(columns, declaredColumns, key)) throw badRequest(`no such column: ${key}`);
    params.push(value);
    clauses.push(`"${key}" = $${params.length}`);
  }

  const direction = /desc/i.test(orderBy) ? 'desc' : 'asc';
  const sortColumn = orderBy.split(/\s+/)[0];
  if (sortColumn !== 'created_at' && sortColumn !== 'updated_at' && !allowedColumn(columns, declaredColumns, sortColumn)) {
    throw badRequest(`cannot sort by ${sortColumn}`);
  }

  params.push(Math.min(Number(limit) || 100, 500), Number(offset) || 0);
  return q(
    `select ${projection(declaredColumns)} from appdata."${meta.physical_name}" where ${clauses.join(' and ')}
      order by "${sortColumn}" ${direction} limit $${params.length - 1} offset $${params.length}`,
    params
  );
}

export async function insert({ namespace, table, workspaceId, installationId, values, anonymous = false, declaredColumns }) {
  const meta = await resolve(namespace, table, { anonymous, action: 'append' });
  const names = [];
  const placeholders = [];
  const params = [workspaceId, installationId];

  for (const [key, value] of Object.entries(values ?? {})) {
    if (!allowedColumn(meta.columns, declaredColumns, key)) throw badRequest(`no such column: ${key}`);
    params.push(serialise(value, meta.columns[key].type));
    names.push(`"${key}"`);
    placeholders.push(`$${params.length}`);
  }

  return one(
    `insert into appdata."${meta.physical_name}" (workspace_id, installation_id${names.length ? ', ' + names.join(', ') : ''})
     values ($1, $2${placeholders.length ? ', ' + placeholders.join(', ') : ''}) returning ${projection(declaredColumns)}`,
    params
  );
}

export async function update({ namespace, table, workspaceId, id, values, anonymous = false, declaredColumns }) {
  if (anonymous) throw forbidden('A public surface cannot change an existing row');
  const meta = await resolve(namespace, table);
  const sets = [];
  const params = [workspaceId, id];

  for (const [key, value] of Object.entries(values ?? {})) {
    if (!allowedColumn(meta.columns, declaredColumns, key)) throw badRequest(`no such column: ${key}`);
    params.push(serialise(value, meta.columns[key].type));
    sets.push(`"${key}" = $${params.length}`);
  }
  if (!sets.length) throw badRequest('nothing to update');

  const row = await one(
    `update appdata."${meta.physical_name}" set ${sets.join(', ')}, updated_at = now()
      where workspace_id = $1 and id = $2 returning ${projection(declaredColumns)}`,
    params
  );
  if (!row) throw notFound('no such row');
  return row;
}

export async function remove({ namespace, table, workspaceId, id, anonymous = false }) {
  if (anonymous) throw forbidden('A public surface cannot delete a row');
  const meta = await resolve(namespace, table);
  const row = await one(
    `delete from appdata."${meta.physical_name}" where workspace_id = $1 and id = $2 returning id`,
    [workspaceId, id]
  );
  if (!row) throw notFound('no such row');
  return { deleted: row.id };
}

// Uninstalling keeps records unless the workspace administrator requests deletion.
export async function dropWorkspaceData({ namespace, workspaceId }, db = { q, one }) {
  const tables = await db.q('select physical_name from platform.provisioned_tables where namespace = $1', [namespace]);
  let deleted = 0;
  for (const t of tables) {
    const rows = await db.q(`delete from appdata."${t.physical_name}" where workspace_id = $1 returning id`, [workspaceId]);
    deleted += rows.length;
  }
  return deleted;
}

export async function countWorkspaceRows({ namespace, workspaceId }, db = { q, one }) {
  const tables = await db.q('select physical_name from platform.provisioned_tables where namespace = $1', [namespace]);
  let total = 0;
  for (const t of tables) {
    const row = await db.one(`select count(*)::int as n from appdata."${t.physical_name}" where workspace_id = $1`, [workspaceId]);
    total += row.n;
  }
  return total;
}

function serialise(value, type) {
  if (type === 'json' && value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

// Destructive migration: permanently removes a retired column. Operator-run
// (bin/app-columns.mjs); no HTTP route reaches this. Preconditions:
//   - the column is retired (a published version omitted it),
//   - no installed workspace is still pinned to a version that declares it,
//   - the caller passes the exact confirmation string.
// The column's values are copied to appdata_archive first, in the same transaction.
export const dropConfirmation = (namespace, table, column) => `drop ${namespace}.${table}.${column}`;

export async function dropRetiredColumn({ namespace, table, column, confirm, operator = 'operator' }) {
  identifier(namespace, 'namespace'); identifier(table, 'table name'); identifier(column, 'column');
  if (confirm !== dropConfirmation(namespace, table, column)) {
    throw badRequest(`Confirmation must be exactly: ${dropConfirmation(namespace, table, column)}`);
  }
  return tx(async db => {
    const meta = await db.one(
      'select * from platform.provisioned_tables where namespace = $1 and logical_name = $2 for update', [namespace, table]);
    if (!meta) throw notFound(`no such table: ${table}`);
    if (!Object.hasOwn(meta.retired_columns ?? {}, column)) {
      throw badRequest('Only a retired column can be dropped; publish a version that omits it first');
    }
    const pinned = await db.one(
      `select count(*)::int as n from platform.installations i
         join platform.apps a on a.id = i.app_row_id
        where a.data_namespace = $1 and i.status <> 'uninstalled'
          and i.pinned_manifest -> 'data' -> 'tables' -> $2 -> 'columns' ? $3`, [namespace, table, column]);
    if (pinned.n > 0) {
      throw badRequest(`${pinned.n} installation(s) still run a version that declares this column; upgrade or remove them first`);
    }
    const archive = 'a_' + createHash('sha256').update(`${meta.physical_name}.${column}.${Date.now()}`).digest('hex').slice(0, 24);
    await db.q('create schema if not exists appdata_archive');
    await db.q(`create table appdata_archive."${archive}" as
                  select id, workspace_id, "${column}" as value, now() as archived_at from appdata."${meta.physical_name}"`);
    const [{ n }] = await db.q(`select count(*)::bigint as n from appdata_archive."${archive}"`);
    await db.q(`alter table appdata."${meta.physical_name}" drop column "${column}"`);
    const retired = { ...meta.retired_columns };
    delete retired[column];
    await db.q('update platform.provisioned_tables set retired_columns = $3 where namespace = $1 and logical_name = $2',
      [namespace, table, JSON.stringify(retired)]);
    await db.q(
      `insert into platform.destructive_migrations(namespace,logical_name,column_name,archive_table,rows_archived,confirmed_by)
       values ($1,$2,$3,$4,$5,$6)`, [namespace, table, column, archive, n, operator]);
    return { dropped: `${namespace}.${table}.${column}`, archiveTable: `appdata_archive.${archive}`, rowsArchived: Number(n) };
  });
}
