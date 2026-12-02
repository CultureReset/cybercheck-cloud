// The NODE launcher's view of a workspace's catalog, shaped by
// contract/node-catalog.v1.json. NODE consumes this instead of the internal
// catalog tables, so the internals can change without breaking it.
import { q } from './db.js';
import { listInstalled } from './installs.js';
import { config } from './config.js';

export async function nodeCatalog(workspace) {
  const installed = await listInstalled(workspace.id);
  const ids = new Set(installed.map(i => i.app_id));
  const signed = new Map((await q(
    `select a.app_id, (v.signing_key_id is not null) as signed from platform.releases r
       join platform.apps a on a.id = r.app_row_id join platform.app_versions v on v.id = r.app_version_id where r.channel = 'stable'`)).map(r => [r.app_id, r.signed]));
  const available = await q(
    `select a.app_id, a.name, a.icon, a.summary, v.version,
            (select count(*)::int from platform.app_declared_permissions dp where dp.app_version_id = v.id) as permission_count
       from platform.releases r join platform.apps a on a.id = r.app_row_id join platform.app_versions v on v.id = r.app_version_id
       join platform.stores s on s.id = a.store_id where r.channel = 'stable' and s.enabled order by a.name`);
  return {
    schema: 'nextgent.node-catalog/1',
    platformUrl: config.platformUrl,
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    generatedAt: new Date().toISOString(),
    installed: installed.map(i => ({
      appId: i.app_id, name: i.name, icon: i.icon ?? null, publisher: i.publisher, version: i.version,
      installationId: i.id, enabled: i.enabled, updateAvailable: i.updateAvailable, signed: signed.get(i.app_id) ?? false,
      surfaces: i.surfaces.map(s => ({
        id: s.surface_id, kind: s.kind, title: s.title ?? null, displayMode: s.display_mode ?? null, enabled: s.enabled,
        openPath: `/v1/workspaces/${workspace.id}/installations/${i.id}/surfaces/${s.surface_id}/handoff`,
      })),
    })),
    available: available.filter(a => !ids.has(a.app_id)).map(a => ({
      appId: a.app_id, name: a.name, icon: a.icon ?? null, summary: a.summary ?? null, version: a.version,
      permissionCount: a.permission_count, signed: signed.get(a.app_id) ?? false,
    })),
  };
}
