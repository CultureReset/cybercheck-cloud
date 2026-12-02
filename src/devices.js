import { one, q } from './db.js';
import { badRequest, notFound, unauthorized } from './errors.js';
import { hash, randomToken } from './tokens.js';
import { record } from './audit.js';

const contractId = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const columns = 'id, label, kind, capabilities, created_at, last_seen_at, revoked_at';

export async function registerDevice({ workspaceId, userId, label, kind, capabilities = [] }) {
  if (typeof label !== 'string' || !label.trim() || label.trim().length > 80) {
    throw badRequest('A device needs a label between 1 and 80 characters');
  }
  if (!['device', 'agent'].includes(kind) || !Array.isArray(capabilities) || capabilities.length > 32 ||
      capabilities.some(id => typeof id !== 'string' || id.length > 64 || !contractId.test(id)) ||
      (kind === 'device' && capabilities.length > 0)) {
    throw badRequest('Invalid device kind or capability allowlist');
  }
  const token = 'ngd_' + randomToken();
  const device = await one(
    `insert into platform.devices (workspace_id, registered_by, label, kind, secret_hash, capabilities)
      values ($1, $2, $3, $4, $5, $6) returning ${columns}`,
    [workspaceId, userId, label.trim(), kind, hash(token), [...new Set(capabilities)]]
  );
  await record({ workspaceId, userId, action: 'device.registered', detail: { deviceId: device.id, kind } });
  return { device, token };
}

export async function listDevices(workspaceId) {
  return q(`select ${columns} from platform.devices where workspace_id = $1 order by created_at desc`, [workspaceId]);
}

export async function revokeDevice({ workspaceId, userId, deviceId }) {
  if (!uuid.test(deviceId)) throw notFound('No such device');
  const row = await one(
    'update platform.devices set revoked_at = now() where workspace_id = $1 and id = $2 and revoked_at is null returning id',
    [workspaceId, deviceId]
  );
  if (!row) throw notFound('No active device by that ID');
  await record({ workspaceId, userId, action: 'device.revoked', detail: { deviceId } });
  return { revoked: deviceId };
}

export async function authenticateDevice(header, requiredKind) {
  const match = /^Bearer (ngd_[A-Za-z0-9_-]{20,100})$/i.exec(header ?? '');
  if (!match) throw unauthorized('A device bearer token is required');
  const device = await one(
    `update platform.devices d set last_seen_at = now()
      from platform.workspaces w
      where d.secret_hash = $1 and d.revoked_at is null
        and d.workspace_id = w.id and w.status = 'active'
        and ($2::text is null or d.kind = $2)
      returning d.id, d.workspace_id, d.kind, d.capabilities`,
    [hash(match[1]), requiredKind ?? null]
  );
  if (!device) throw unauthorized('Device token is not valid');
  return device;
}
