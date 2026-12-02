// Hybrid sync: the server holds the authoritative change log; paired devices
// pull from a cursor and replay offline work as idempotent, versioned operations.
//
//  - Every accepted change gets the next dense `seq` for its workspace.
//  - A device may change a record only from the version it last saw
//    (baseVersion). A stale base is a conflict: nothing is applied, the server
//    version is returned and the attempt is kept for the owner to review.
//  - Replaying a batch is safe: each op carries a client-generated opId and a
//    repeat returns its original outcome without applying again.
//  - Revoking a device is itself a log entry, so every other device learns of it
//    on its next pull, and the revoked device's own token stops working at once.

import { createPublicKey } from 'node:crypto';
import { one, q, tx } from './db.js';
import { badRequest, conflict, forbidden, notFound } from './errors.js';
import { hash, randomToken } from './tokens.js';
import { record } from './audit.js';

const name = /^[a-z][a-z0-9._-]{0,63}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const SYSTEM_ENTITY = 'platform.device';
const MAX_OPS = 200;
const MAX_PAYLOAD = 64 * 1024;

// -- pairing ---------------------------------------------------------------

export async function createPairingCode({ workspaceId, userId, label, kind = 'device', capabilities = [], ttlMinutes = 15 }) {
  if (typeof label !== 'string' || !label.trim() || label.trim().length > 80) throw badRequest('A pairing code needs a label of 1 to 80 characters');
  if (!['device', 'executor'].includes(kind)) throw badRequest('Pairing supports device and executor kinds');
  if (!Array.isArray(capabilities) || capabilities.length > 32 || capabilities.some(c => typeof c !== 'string' || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(c)) ||
      (kind === 'device' && capabilities.length)) throw badRequest('Invalid capability list');
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) throw badRequest('ttlMinutes must be between 1 and 60');
  const code = 'ngp_' + randomToken();
  const row = await one(
    `insert into platform.pairing_codes(workspace_id,created_by,code_hash,label,kind,capabilities,expires_at)
      values ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7)) returning id, expires_at`,
    [workspaceId, userId, hash(code), label.trim(), kind, [...new Set(capabilities)], ttlMinutes]
  );
  await record({ workspaceId, userId, action: 'device.pairing_code_created', detail: { pairingId: row.id, kind } });
  return { id: row.id, code, expiresAt: row.expires_at };
}

// Public, unauthenticated: possession of an unexpired one-time code is the credential.
export async function redeemPairingCode({ code, publicKey }) {
  if (typeof code !== 'string' || !/^ngp_[A-Za-z0-9_-]{20,100}$/.test(code)) throw badRequest('Invalid pairing code');
  return tx(async db => {
    const pairing = await db.one(
      `update platform.pairing_codes set used_at = now()
        where code_hash = $1 and used_at is null and expires_at > now() returning *`, [hash(code)]);
    if (!pairing) throw forbidden('This pairing code is invalid, expired or already used');
    let pem = null;
    if (pairing.kind === 'executor') {
      try { const key = createPublicKey(publicKey); if (key.asymmetricKeyType !== 'ed25519') throw new Error(); pem = key.export({ type: 'spki', format: 'pem' }); }
      catch { throw badRequest('An executor must present an Ed25519 public key (PEM)'); }
    }
    const token = 'ngd_' + randomToken();
    const device = await db.one(
      `insert into platform.devices(workspace_id,registered_by,label,kind,secret_hash,capabilities,public_key)
        values ($1,$2,$3,$4,$5,$6,$7) returning id, workspace_id, label, kind, capabilities`,
      [pairing.workspace_id, pairing.created_by, pairing.label, pairing.kind, hash(token), pairing.capabilities, pem]
    );
    await db.q('update platform.pairing_codes set device_id = $2 where id = $1', [pairing.id, device.id]);
    await db.q('insert into platform.audit_log(workspace_id,actor_user_id,action,detail) values ($1,$2,$3,$4)',
      [pairing.workspace_id, pairing.created_by, 'device.paired', JSON.stringify({ deviceId: device.id, kind: device.kind })]);
    return { device, token };
  });
}

// -- change log ------------------------------------------------------------

// Appends under a per-workspace lock so seq is dense and ordered.
export async function appendChange(db, { workspaceId, entity, entityId, op, version, payload = null, originDevice = null, opId = null }) {
  await db.q('select pg_advisory_xact_lock(hashtextextended($1, 0))', ['nextgent.changelog:' + workspaceId]);
  const { seq } = await db.one('select coalesce(max(seq),0) + 1 as seq from platform.change_log where workspace_id = $1', [workspaceId]);
  await db.q(
    `insert into platform.change_log(workspace_id,seq,entity,entity_id,op,version,payload,origin_device,op_id)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [workspaceId, seq, entity, entityId, op, version, payload === null ? null : JSON.stringify(payload), originDevice, opId]
  );
  return Number(seq);
}

export async function pull({ workspaceId, since = 0, limit = 200 }) {
  const cursor = Number(since);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw badRequest('since must be a non-negative integer');
  const rows = await q(
    `select seq, entity, entity_id, op, version, payload, origin_device, at from platform.change_log
      where workspace_id = $1 and seq > $2 order by seq limit $3`,
    [workspaceId, cursor, Math.min(Math.max(Number(limit) || 200, 1), 500)]
  );
  const [{ head }] = await q('select coalesce(max(seq),0)::bigint as head from platform.change_log where workspace_id = $1', [workspaceId]);
  const changes = rows.map(r => ({ ...r, seq: Number(r.seq), version: Number(r.version) }));
  return { changes, cursor: changes.length ? changes.at(-1).seq : cursor, head: Number(head), more: changes.length > 0 && changes.at(-1).seq < Number(head) };
}

function validateOp(op) {
  if (!op || typeof op !== 'object' || !uuid.test(op.opId ?? '') || !name.test(op.entity ?? '') || op.entity === SYSTEM_ENTITY ||
      typeof op.entityId !== 'string' || !op.entityId || op.entityId.length > 128 ||
      !['upsert', 'delete'].includes(op.op) || !Number.isSafeInteger(op.baseVersion) || op.baseVersion < 0 ||
      (op.op === 'upsert' && (op.payload === null || typeof op.payload !== 'object' || Array.isArray(op.payload) ||
        JSON.stringify(op.payload).length > MAX_PAYLOAD))) {
    throw badRequest('Invalid sync operation');
  }
}

// Applies a device's queued operations in order. Returns one result per op:
// applied | duplicate | conflict. A conflict does not stop later, independent ops.
export async function push({ device, ops }) {
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS) throw badRequest(`Send between 1 and ${MAX_OPS} operations`);
  ops.forEach(validateOp);
  return tx(async db => {
    // The device may have been revoked while its batch was in flight.
    const live = await db.one('select 1 from platform.devices where id = $1 and revoked_at is null for share', [device.id]);
    if (!live) throw forbidden('This device has been revoked');
    const results = [];
    for (const op of ops) {
      await db.q('select pg_advisory_xact_lock(hashtextextended($1, 0))', ['nextgent.changelog:' + device.workspace_id]);
      const prior = await db.one('select seq, version, entity, entity_id, op, payload from platform.change_log where workspace_id=$1 and op_id=$2', [device.workspace_id, op.opId]);
      if (prior) {
        const same = prior.entity === op.entity && prior.entity_id === op.entityId && prior.op === op.op;
        if (!same) throw conflict('This opId was already used for a different operation');
        results.push({ opId: op.opId, status: 'duplicate', seq: Number(prior.seq), version: Number(prior.version) });
        continue;
      }
      const current = await db.one(
        'select version, deleted, payload from platform.sync_records where workspace_id=$1 and entity=$2 and entity_id=$3 for update',
        [device.workspace_id, op.entity, op.entityId]);
      const serverVersion = current ? Number(current.version) : 0;
      if (op.baseVersion !== serverVersion) {
        await db.q(
          `insert into platform.sync_conflicts(workspace_id,device_id,op_id,entity,entity_id,base_version,server_version,attempted)
            values ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [device.workspace_id, device.id, op.opId, op.entity, op.entityId, op.baseVersion, serverVersion, JSON.stringify(op.payload ?? null)]);
        results.push({ opId: op.opId, status: 'conflict', serverVersion,
          server: current ? { deleted: current.deleted, payload: current.payload } : null });
        continue;
      }
      if (op.op === 'delete' && (!current || current.deleted)) {
        results.push({ opId: op.opId, status: 'conflict', serverVersion, server: current ? { deleted: true, payload: null } : null });
        continue;
      }
      const version = serverVersion + 1;
      const payload = op.op === 'delete' ? null : op.payload;
      await db.q(
        `insert into platform.sync_records(workspace_id,entity,entity_id,version,deleted,payload)
          values ($1,$2,$3,$4,$5,$6)
          on conflict (workspace_id,entity,entity_id) do update set version=excluded.version, deleted=excluded.deleted,
            payload=excluded.payload, updated_at=now()`,
        [device.workspace_id, op.entity, op.entityId, version, op.op === 'delete', payload === null ? null : JSON.stringify(payload)]);
      const seq = await appendChange(db, { workspaceId: device.workspace_id, entity: op.entity, entityId: op.entityId,
        op: op.op, version, payload, originDevice: device.id, opId: op.opId });
      results.push({ opId: op.opId, status: 'applied', seq, version });
    }
    return { results };
  });
}

export async function listConflicts(workspaceId) {
  return q(
    `select id, device_id, op_id, entity, entity_id, base_version, server_version, attempted, at
       from platform.sync_conflicts where workspace_id = $1 order by at desc limit 100`, [workspaceId]);
}

export async function revokeWithPropagation({ workspaceId, userId, deviceId }) {
  if (!uuid.test(deviceId)) throw notFound('No such device');
  return tx(async db => {
    const row = await db.one(
      'update platform.devices set revoked_at = now() where workspace_id=$1 and id=$2 and revoked_at is null returning id, kind',
      [workspaceId, deviceId]);
    if (!row) throw notFound('No active device by that ID');
    const seq = await appendChange(db, { workspaceId, entity: SYSTEM_ENTITY, entityId: deviceId, op: 'delete', version: 1,
      payload: { reason: 'revoked', kind: row.kind } });
    await db.q('insert into platform.audit_log(workspace_id,actor_user_id,action,detail) values ($1,$2,$3,$4)',
      [workspaceId, userId, 'device.revoked', JSON.stringify({ deviceId })]);
    return { revoked: deviceId, seq };
  });
}
