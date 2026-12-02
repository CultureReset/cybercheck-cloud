import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { q, one } from './db.js';
import { badRequest, PlatformError } from './errors.js';

const validName = /^[a-z][a-z0-9._-]{0,63}$/;
function masterKey() {
  const raw = process.env.NEXTGENT_SECRET_KEY;
  if (!raw || !/^[a-f0-9]{64}$/i.test(raw)) {
    throw new PlatformError(503,'secret_key_missing','Configure the platform encryption key before managing secrets');
  }
  return Buffer.from(raw,'hex');
}
export async function storeSecret(workspaceId, name, value) {
  if (!validName.test(name) || typeof value !== 'string' || !value || value.length > 16000) {
    throw badRequest('Invalid secret name or value');
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',masterKey(),nonce);
  cipher.setAAD(Buffer.from(workspaceId + ':' + name));
  const ciphertext = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  await q(
    `insert into platform.secrets(workspace_id,name,ciphertext,nonce,tag) values($1,$2,$3,$4,$5)
      on conflict(workspace_id,name) do update set ciphertext=excluded.ciphertext,
        nonce=excluded.nonce,tag=excluded.tag,updated_at=now()`,
    [workspaceId,name,ciphertext,nonce,cipher.getAuthTag()]
  );
  return { name };
}
export function listSecrets(workspaceId) {
  return q('select name,updated_at from platform.secrets where workspace_id=$1 order by name',[workspaceId]);
}
export async function resolveSecret(workspaceId,name) {
  const row = await one('select * from platform.secrets where workspace_id=$1 and name=$2',[workspaceId,name]);
  if (!row) return null;
  const cipher = createDecipheriv('aes-256-gcm',masterKey(),row.nonce);
  cipher.setAAD(Buffer.from(workspaceId + ':' + name));
  cipher.setAuthTag(row.tag);
  return Buffer.concat([cipher.update(row.ciphertext),cipher.final()]).toString('utf8');
}
export async function removeSecret(workspaceId,name) {
  await q('delete from platform.secrets where workspace_id=$1 and name=$2',[workspaceId,name]);
  return { removed: name };
}
