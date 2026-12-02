import { connectorsFor, readConnector } from '../adapters/mcp-connectors.js';
import { q, one } from './db.js';
import { select } from './appdata.js';
import { list as listContacts } from './contacts.js';
import { forbidden } from './errors.js';

export async function toolsFor(device) {
  const rows = await q(
    `select c.capability_id, c.summary, i.pinned_manifest, i.id as installation_id
      from platform.installations i
      join platform.app_declared_capabilities c on c.app_version_id = i.app_version_id
      where i.workspace_id = $1 and i.enabled and i.status = 'installed'
        and c.direction = 'provides' and c.capability_id::text = any($2::text[])
      order by c.capability_id`,
    [device.workspace_id, device.capabilities]
  );
  const tools = [];
  for (const row of rows) {
    const descriptor = row.pinned_manifest.capabilities?.provides?.find(item => item.id === row.capability_id);
    if (descriptor?.agent_read) tools.push({ ...row, dataSource: descriptor.agent_read });
  }
  for (const connector of connectorsFor(device.workspace_id)) {
    for (const tool of connector.readTools) {
      if (device.capabilities.includes(tool.capability)) tools.push({
        capability_id: tool.capability, summary: 'Read from ' + connector.id,
        connectorId: connector.id,
      });
    }
  }
  return tools.filter(tool => tools.filter(candidate => candidate.capability_id === tool.capability_id).length === 1);
}

export async function runAgentRead(device, capability, args = {}) {
  const tool = (await toolsFor(device)).find(candidate => candidate.capability_id === capability);
  if (!tool) throw forbidden('This capability is unavailable to this agent');
  let result;
  try {
    if (tool.connectorId) {
      result = await readConnector({workspaceId:device.workspace_id,connectorId:tool.connectorId,capability,args});
    } else if (Object.keys(args).length) {
      throw forbidden('Application record reads accept no arguments');
    } else if (tool.dataSource.source === 'contacts') {
      const grant = await one(
        `select 1 from platform.installation_permissions
          where installation_id = $1 and permission_id = 'contacts.read' and revoked_at is null`,
        [tool.installation_id]
      );
      if (!grant) throw forbidden('This installation needs contacts.read');
      result = await listContacts({ workspaceId: device.workspace_id, limit: 50 });
    } else {
      result = await select({
        namespace: tool.pinned_manifest.data.namespace,
        table: tool.dataSource.table,
        workspaceId: device.workspace_id,
        limit: 50,
        declaredColumns: Object.keys(tool.pinned_manifest.data.tables[tool.dataSource.table].columns),
      });
    }
  } catch (error) {
    await receipt(device, capability, 'failed');
    throw error;
  }
  return { receipt: await receipt(device, capability, 'completed'), result };
}

function receipt(device, capability, status) {
  return one(
    `insert into platform.agent_read_tasks (workspace_id, device_id, capability, status)
      values ($1, $2, $3, $4) returning id, capability, status, created_at`,
    [device.workspace_id, device.id, capability, status]
  );
}
