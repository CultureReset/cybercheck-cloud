import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { q, one } from './db.js';
import { badRequest, PlatformError } from './errors.js';

const validName = /^[a-z][a-z0-9._-]{0,63}$/;
const HEX_KEY = /^[a-f0-9]{64}$/i;
// A key is named by a fingerprint of itself, so rotation needs no extra setting
// and the identifier reveals nothing usable.
const keyId = key => createHash('sha256').update(key).digest('hex').slice(0, 12);
function activeKey() {
  const raw = process.env.NEXTGENT_SECRET_KEY;
  if (!raw || !HEX_KEY.test(raw)) {
    throw new PlatformError(503,'secret_key_missing','Configure the platform encryption key before managing secrets');
  }
  const key = Buffer.from(raw,'hex');
  return { id: keyId(key), key };
}
// Keys that may still decrypt existing rows while a rotation is in progress.
function previousKeys() {
  return (process.env.NEXTGENT_SECRET_KEY_PREVIOUS ?? '').split(',').map(v => v.trim()).filter(Boolean).map(raw => {
    if (!HEX_KEY.test(raw)) throw new PlatformError(503,'secret_key_invalid','NEXTGENT_SECRET_KEY_PREVIOUS must contain 64-hex-digit keys');
    const key = Buffer.from(raw,'hex');
    return { id: keyId(key), key };
  });
}
function seal(workspaceId, name, value, { key }) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(workspaceId + ':' + name));
  const ciphertext = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}
function open(row, { key }) {
  const cipher = createDecipheriv('aes-256-gcm',key,row.nonce);
  cipher.setAAD(Buffer.from(row.workspace_id + ':' + row.name));
  cipher.setAuthTag(row.tag);
  return Buffer.concat([cipher.update(row.ciphertext),cipher.final()]).toString('utf8');
}
function decrypt(row) {
  const active = activeKey();
  const ring = [active, ...previousKeys()];
  const candidates = row.key_id ? ring.filter(k => k.id === row.key_id) : ring;
  for (const candidate of candidates) {
    try { return open(row, candidate); } catch { /* try the next key */ }
  }
  throw new PlatformError(503,'secret_key_unavailable','The key that encrypted this value is not configured');
}
export async function storeSecret(workspaceId, name, value) {
  if (!validName.test(name) || typeof value !== 'string' || !value || value.length > 16000) {
    throw badRequest('Invalid secret name or value');
  }
  const active = activeKey();
  const { ciphertext, nonce, tag } = seal(workspaceId, name, value, active);
  await q(
    `insert into platform.secrets(workspace_id,name,ciphertext,nonce,tag,key_id) values($1,$2,$3,$4,$5,$6)
      on conflict(workspace_id,name) do update set ciphertext=excluded.ciphertext,
        nonce=excluded.nonce,tag=excluded.tag,key_id=excluded.key_id,updated_at=now()`,
    [workspaceId,name,ciphertext,nonce,tag,active.id]
  );
  return { name };
}
export function listSecrets(workspaceId) {
  return q('select name,updated_at from platform.secrets where workspace_id=$1 order by name',[workspaceId]);
}
export async function resolveSecret(workspaceId,name) {
  const row = await one('select * from platform.secrets where workspace_id=$1 and name=$2',[workspaceId,name]);
  return row ? decrypt(row) : null;
}
export async function removeSecret(workspaceId,name) {
  await q('delete from platform.secrets where workspace_id=$1 and name=$2',[workspaceId,name]);
  return { removed: name };
}

// Re-encrypts every value that is not under the active key. Run with the new key
// in NEXTGENT_SECRET_KEY and the old one in NEXTGENT_SECRET_KEY_PREVIOUS. Every
// row is decrypted before any is rewritten, so a missing old key changes nothing.
export async function rotateSecrets() {
  const active = activeKey();
  const rows = await q('select * from platform.secrets where key_id is distinct from $1 order by workspace_id, name',[active.id]);
  const plain = rows.map(row => ({ row, value: decrypt(row) }));
  for (const { row, value } of plain) {
    const sealed = seal(row.workspace_id, row.name, value, active);
    await q(
      'update platform.secrets set ciphertext=$3,nonce=$4,tag=$5,key_id=$6 where workspace_id=$1 and name=$2',
      [row.workspace_id,row.name,sealed.ciphertext,sealed.nonce,sealed.tag,active.id]
    );
  }
  return { rotated: plain.length, keyId: active.id };
}
