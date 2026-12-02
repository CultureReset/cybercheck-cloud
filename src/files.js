import { createHash } from 'node:crypto';
import { one, q } from './db.js';
import { badRequest, notFound } from './errors.js';

export async function putFile({ workspaceId, installationId = null, name, base64 }) {
  if (typeof name !== 'string' || !name.trim() || name.length > 150 || /[\x00-\x1f\/\\]/.test(name) ||
      typeof base64 !== 'string' || base64.length > 349528 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
    throw badRequest('Invalid file. Use a plain filename and base64 content up to 256 KiB');
  }
  const content = Buffer.from(base64,'base64');
  if (content.length > 262144) throw badRequest('File exceeds 256 KiB');
  return one(
    `insert into platform.files(workspace_id,installation_id,name,content,sha256)
      values($1,$2,$3,$4,$5) returning id,name,sha256,created_at`,
    [workspaceId,installationId,name.trim(),content,createHash('sha256').update(content).digest('hex')]
  );
}
export function listFiles({workspaceId,installationId}) {
  return q(
    `select id,name,sha256,octet_length(content) as size_bytes,created_at from platform.files
      where workspace_id=$1 and ($2::uuid is null or installation_id in (
        select previous.id from platform.installations previous
          join platform.installations current on current.app_row_id=previous.app_row_id
            and current.workspace_id=previous.workspace_id
          where current.id=$2
      )) order by created_at desc limit 100`,
    [workspaceId,installationId ?? null]
  );
}
export async function getFile({workspaceId,installationId,id}) {
  const file = await one(
    `select * from platform.files where workspace_id=$1 and id=$3
      and ($2::uuid is null or installation_id in (
        select previous.id from platform.installations previous
          join platform.installations current on current.app_row_id=previous.app_row_id
            and current.workspace_id=previous.workspace_id
          where current.id=$2
      ))`, [workspaceId,installationId ?? null,id]
  );
  if (!file) throw notFound('No such file');
  return file;
}
export function sendFile(res,file) {
  res.set('content-type','application/octet-stream');
  res.set('x-content-type-options','nosniff');
  res.set('cache-control','private, no-store');
  res.set('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name));
  res.send(file.content);
}
