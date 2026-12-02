import { tx } from './db.js';
import { PlatformError } from './errors.js';

export async function exportWorkspace(workspaceId) {
  return tx(async db => {
    await db.q('set transaction isolation level repeatable read read only');
    const workspace = await db.one('select id,slug,name from platform.workspaces where id=$1',[workspaceId]);
    const installations = await db.q(
      'select id,pinned_manifest,status,enabled,installed_at,uninstalled_at from platform.installations where workspace_id=$1',
      [workspaceId]
    );
    const contacts = await db.q('select * from platform.contacts where workspace_id=$1',[workspaceId]);
    const files = await db.q('select id,name,sha256,content,created_at from platform.files where workspace_id=$1',[workspaceId]);
    // Shared memories and consent records belong to the workspace. Personal memories
    // belong to their author and are not part of an administrator's export.
    const memories = await db.q("select id,title,content,tags,source,created_at from platform.memories where workspace_id=$1 and scope='workspace' order by created_at",[workspaceId]);
    const knowledgeSources = await db.q('select id,connector_id,account_ref,description,consented_at,revoked_at from platform.knowledge_sources where workspace_id=$1 order by consented_at',[workspaceId]);
    const syncRecords = await db.q('select entity,entity_id,version,deleted,payload,updated_at from platform.sync_records where workspace_id=$1 order by entity,entity_id',[workspaceId]);
    const tables = await db.q('select namespace,logical_name,physical_name from platform.provisioned_tables order by namespace,logical_name');
    const applications = [];
    let size = 0;
    for (const table of tables) {
      if (!/^[a-z][a-z0-9_]*$/.test(table.physical_name)) throw new Error('Invalid provisioned table name');
      const rows = await db.q(`select * from appdata."${table.physical_name}" where workspace_id=$1 order by id`,[workspaceId]);
      size += Buffer.byteLength(JSON.stringify(rows));
      if (size > 25 * 1024 * 1024) throw new PlatformError(413,'export_too_large','Use a database backup for exports larger than 25 MiB');
      if (rows.length) applications.push({ namespace:table.namespace,table:table.logical_name,rows });
    }
    const result = {
      schemaVersion:1,createdAt:new Date().toISOString(),workspace,installations,contacts,applications,memories,knowledgeSources,syncRecords,
      files:files.map(file=>({...file,content:file.content.toString('base64')})),
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 25 * 1024 * 1024) {
      throw new PlatformError(413,'export_too_large','Use a database backup for exports larger than 25 MiB');
    }
    return result;
  });
}
