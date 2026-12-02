import { exportWorkspace } from '../../workspace-export.js';
import { connectorsFor, readConnector } from '../../../adapters/mcp-connectors.js';
import { listSecrets, storeSecret, removeSecret } from '../../secrets.js';
import { listFiles, putFile, getFile, sendFile } from '../../files.js';
import { submitTask, inputHash, taskFor, approveTask, cancelTask, reconcileTask } from '../../task-queue.js';
import { validateTask } from '../../task-validation.js';
import { listRuntimes, runtimeFor, probeRuntime } from '../../../adapters/runtime-registry.js';
import { notificationsFor, readNotification } from '../../notifications.js';
import { Router } from 'express';
import * as installs from '../../installs.js';
import * as identity from '../../identity.js';
import * as audit from '../../audit.js';
import * as oauth from '../../oauth.js';
import { requireUser, requireWorkspaceRole } from '../auth.js';
import { listDevices, registerDevice, revokeDevice } from '../../devices.js';
import { q, one } from '../../db.js';
import { forbidden } from '../../errors.js';
import { complete, listModels, stream as streamModel } from '../../model-providers.js';
import { config } from '../../config.js';
import { usageSummary } from '../../usage.js';
import { createPairingCode, listConflicts } from '../../sync.js';
import { assertExecutorCan } from '../../physical.js';
import * as knowledge from '../../knowledge.js';
import { channelFor, validateMessage } from '../../channels.js';
import { mapTenant, unmapTenant, tenantsFor } from '../../external-identity.js';
import { nodeCatalog } from '../../node-catalog.js';

export const router = Router({ mergeParams: true });

router.use('/:workspaceId', requireUser, requireWorkspaceRole(['owner', 'admin', 'member', 'viewer']));

const admin = requireWorkspaceRole(['owner', 'admin']);

router.get('/:workspaceId', async (req, res, next) => {
  try {
    res.json({ workspace: req.workspace, members: await identity.membersOf(req.workspace.id) });
  } catch (e) { next(e); }
});

router.get('/:workspaceId/installations', async (req, res, next) => {
  try { res.json({ installations: await installs.listInstalled(req.workspace.id) }); } catch (e) { next(e); }
});

router.post('/:workspaceId/installations', admin, async (req, res, next) => {
  try {
    res.status(201).json(await installs.install({
      workspaceId: req.workspace.id,
      userId: req.user.id,
      appId: req.body?.appId,
      grants: req.body?.grants ?? [],
      surfaces: req.body?.surfaces ?? null,
      settings: req.body?.settings ?? {},
    }));
  } catch (e) { next(e); }
});

router.delete('/:workspaceId/installations/:installationId', admin, async (req, res, next) => {
  try {
    res.json(await installs.uninstall({
      workspaceId: req.workspace.id,
      installationId: req.params.installationId,
      userId: req.user.id,
      deleteData: req.query.delete_data === 'true',
    }));
  } catch (e) { next(e); }
});

router.post('/:workspaceId/installations/:installationId/enabled', admin, async (req, res, next) => {
  try {
    res.json(await installs.setEnabled({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      userId: req.user.id, enabled: req.body?.enabled,
    }));
  } catch (e) { next(e); }
});

router.post('/:workspaceId/installations/:installationId/update', admin, async (req, res, next) => {
  try {
    res.json(await installs.update({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      userId: req.user.id, grants: req.body?.grants ?? [],
    }));
  } catch (e) { next(e); }
});

router.patch('/:workspaceId/installations/:installationId/surfaces/:surfaceId', admin, async (req, res, next) => {
  try {
    res.json(await installs.setSurface({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      surfaceId: req.params.surfaceId, userId: req.user.id, patch: req.body ?? {},
    }));
  } catch (e) { next(e); }
});

router.post('/:workspaceId/installations/:installationId/permissions', admin, async (req, res, next) => {
  try {
    res.json(await installs.grantPermission({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      userId: req.user.id, permissionId: req.body?.permissionId,
    }));
  } catch (e) { next(e); }
});

router.delete('/:workspaceId/installations/:installationId/permissions/:permissionId', admin, async (req, res, next) => {
  try {
    res.json(await installs.revokePermission({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      userId: req.user.id, permissionId: req.params.permissionId,
    }));
  } catch (e) { next(e); }
});

// The URL to put in an iframe, with a one-time code inside it.
router.post('/:workspaceId/installations/:installationId/surfaces/:surfaceId/handoff', async (req, res, next) => {
  try {
    res.json(await oauth.handoff({
      workspaceId: req.workspace.id, installationId: req.params.installationId,
      surfaceId: req.params.surfaceId, userId: req.user.id,
      platformOrigin: config.platformUrl,
    }));
  } catch (e) { next(e); }
});

router.get('/:workspaceId/audit', admin, async (req, res, next) => {
  try { res.json({ entries: await audit.forWorkspace(req.workspace.id) }); } catch (e) { next(e); }
});


router.get('/:workspaceId/devices', admin, async (req, res) => {
  res.json({ devices: await listDevices(req.workspace.id) });
});

router.post('/:workspaceId/devices', admin, async (req, res) => {
  const { label, kind, capabilities } = req.body ?? {};
  res.status(201).json(await registerDevice({
    workspaceId: req.workspace.id, userId: req.user.id, label, kind, capabilities,
  }));
});

router.delete('/:workspaceId/devices/:deviceId', admin, async (req, res) => {
  res.json(await revokeDevice({ workspaceId: req.workspace.id, userId: req.user.id, deviceId: req.params.deviceId }));
});

router.get('/:workspaceId/agent-reads', admin, async (req, res) => {
  const tasks = await q(
    `select id, device_id, capability, status, created_at from platform.agent_read_tasks
      where workspace_id = $1 order by created_at desc limit 100`,
    [req.workspace.id]
  );
  res.json({ tasks });
});

router.get('/:workspaceId/models', admin, (req, res) => {
  res.json({ models: listModels(req.workspace.id) });
});

router.post('/:workspaceId/models/:modelId/complete', admin, async (req, res) => {
  res.json(await complete({ workspaceId: req.workspace.id, id: req.params.modelId, prompt: req.body?.prompt, maxTokens: req.body?.maxTokens }));
});

router.post('/:workspaceId/models/:modelId/stream', admin, async (req, res) => {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  await streamModel({ workspaceId: req.workspace.id, id: req.params.modelId, prompt: req.body?.prompt,
    maxTokens: req.body?.maxTokens, res, signal: controller.signal });
});

router.get('/:workspaceId/tasks', admin, async (req, res) => {
  const tasks = await q(
    `select id,kind,input,state,run_at,attempts,external_id,result,error_code,created_at,updated_at
      from platform.tasks where workspace_id = $1 order by created_at desc limit 100`, [req.workspace.id]
  );
  res.json({ tasks: tasks.map(task => ({ ...task, inputHash: inputHash(task.input) })) });
});

router.post('/:workspaceId/tasks', admin, async (req, res) => {
  const { kind, input, idempotencyKey, runAt } = req.body ?? {};
  const data = validateTask(kind, input);
  if (kind === 'runtime') runtimeFor(req.workspace.id, data.runtimeId);
  if (kind === 'message') validateMessage(channelFor(req.workspace.id, data.channelId), data);
  if (kind === 'physical_action') await assertExecutorCan(req.workspace.id, data.deviceId, data.action);
  res.status(202).json({ task: await submitTask({
    workspaceId: req.workspace.id, userId: req.user.id,
    kind, input: data, idempotencyKey, runAt,
  }) });
});

router.post('/:workspaceId/tasks/:taskId/approve', admin, async (req, res) => {
  res.json(await approveTask({
    workspaceId: req.workspace.id, userId: req.user.id,
    taskId: req.params.taskId, expectedHash: req.body?.inputHash,
  }));
});

router.post('/:workspaceId/tasks/:taskId/cancel', admin, async (req, res) => {
  res.json(await cancelTask({ workspaceId: req.workspace.id, userId: req.user.id, taskId: req.params.taskId }));
});

router.get('/:workspaceId/tasks/:taskId', admin, async (req, res) => {
  const task = await taskFor(req.workspace.id, req.params.taskId);
  const history = await q('select state,at,detail from platform.task_history where task_id = $1 order by id', [task.id]);
  const physical = task.kind === 'physical_action' ? await one(
    `select a.id, a.state, a.action, a.expires_at, r.id as receipt_id, r.outcome, r.evidence_kind, r.evidence_sha256, r.evidence_file_id, r.late
       from platform.physical_actions a left join platform.action_receipts r on r.action_id = a.id where a.task_id = $1`, [task.id]) : null;
  res.json({ task: { ...task, inputHash: inputHash(task.input) }, history, ...(physical && { physical }) });
});

router.get('/:workspaceId/runtimes', admin, (req, res) => {
  res.json({ runtimes: listRuntimes(req.workspace.id) });
});

router.get('/:workspaceId/runtimes/:runtimeId/probe', admin, async (req, res) => {
  res.json(await probeRuntime(runtimeFor(req.workspace.id, req.params.runtimeId)));
});

router.get('/:workspaceId/notifications', async (req, res) => {
  res.json({ notifications: await notificationsFor(req.workspace.id, req.user.id) });
});

router.post('/:workspaceId/notifications/:notificationId/read', async (req, res) => {
  res.json(await readNotification(req.workspace.id, req.user.id, req.params.notificationId));
});

router.get('/:workspaceId/secrets', admin, async (req,res) => {
  res.json({secrets: await listSecrets(req.workspace.id)});
});
router.post('/:workspaceId/secrets', admin, async (req,res) => {
  res.status(201).json(await storeSecret(req.workspace.id, req.body?.name, req.body?.value));
});
router.delete('/:workspaceId/secrets/:name', admin, async (req,res) => {
  res.json(await removeSecret(req.workspace.id,req.params.name));
});
router.get('/:workspaceId/files', async (req,res) => {
  res.json({files: await listFiles({workspaceId:req.workspace.id})});
});
router.post('/:workspaceId/files', admin, async (req,res) => {
  res.status(201).json({file: await putFile({workspaceId:req.workspace.id,name:req.body?.name,base64:req.body?.base64})});
});
router.get('/:workspaceId/files/:fileId', async (req,res) => {
  sendFile(res,await getFile({workspaceId:req.workspace.id,id:req.params.fileId}));
});

router.get('/:workspaceId/connectors', admin, (req,res) => {
  res.json({connectors: connectorsFor(req.workspace.id).map(({id,readTools})=>({id,readTools}))});
});
router.post('/:workspaceId/connectors/:connectorId/read', admin, async (req,res) => {
  res.json(await readConnector({
    workspaceId:req.workspace.id,connectorId:req.params.connectorId,
    capability:req.body?.capability,args:req.body?.arguments,
  }));
});

router.get('/:workspaceId/export', admin, async (req,res) => {
  const exported=await exportWorkspace(req.workspace.id);
  res.set('cache-control','private, no-store');
  res.set('content-disposition','attachment; filename="nextgent-workspace.json"');
  res.json(exported);
});

router.post('/:workspaceId/tasks/:taskId/reconcile', admin, async (req,res) => {
  res.json(await reconcileTask({
    workspaceId:req.workspace.id,userId:req.user.id,taskId:req.params.taskId,
    externalId:req.body?.externalId,confirmedNoRemoteJob:req.body?.confirmedNoRemoteJob === true,
  }));
});

router.get('/:workspaceId/usage', admin, async (req,res) => {
  res.json(await usageSummary(req.workspace.id));
});

router.post('/:workspaceId/pairing-codes', admin, async (req,res) => {
  const { label, kind, capabilities, ttlMinutes } = req.body ?? {};
  res.status(201).json(await createPairingCode({ workspaceId: req.workspace.id, userId: req.user.id, label, kind, capabilities, ttlMinutes }));
});
router.get('/:workspaceId/sync/conflicts', admin, async (req,res) => {
  res.json({ conflicts: await listConflicts(req.workspace.id) });
});

// Knowledge sources record that the workspace consented to an index reading an account.
router.get('/:workspaceId/knowledge/sources', admin, async (req,res) => {
  res.json({ sources: await knowledge.listSources(req.workspace.id) });
});
router.post('/:workspaceId/knowledge/sources', admin, async (req,res) => {
  res.status(201).json({ source: await knowledge.recordConsent({ workspaceId: req.workspace.id, userId: req.user.id,
    connectorId: req.body?.connectorId, accountRef: req.body?.accountRef, description: req.body?.description ?? null }) });
});
router.delete('/:workspaceId/knowledge/sources/:sourceId', admin, async (req,res) => {
  res.json(await knowledge.revokeConsent({ workspaceId: req.workspace.id, userId: req.user.id, sourceId: req.params.sourceId }));
});
router.post('/:workspaceId/knowledge/search', async (req,res) => {
  res.json(await knowledge.searchAll({ workspaceId: req.workspace.id, userId: req.user.id,
    query: req.body?.query, limit: req.body?.limit, connectorId: req.body?.connectorId ?? null }));
});
router.post('/:workspaceId/memories', async (req,res) => {
  if (req.workspace.role === 'viewer') throw forbidden('Viewers cannot write memories');
  res.status(201).json({ memory: await knowledge.remember({ workspaceId: req.workspace.id, userId: req.user.id, ...pick(req.body, ['scope','title','content','tags','source']) }) });
});
router.delete('/:workspaceId/memories/:memoryId', async (req,res) => {
  res.json(await knowledge.forget({ workspaceId: req.workspace.id, userId: req.user.id, role: req.workspace.role, memoryId: req.params.memoryId }));
});
const pick = (body, keys) => Object.fromEntries(keys.filter(k => body?.[k] !== undefined).map(k => [k, body[k]]));

router.get('/:workspaceId/node/catalog', async (req,res) => {
  res.json(await nodeCatalog(req.workspace));
});
router.get('/:workspaceId/external-tenants', admin, async (req,res) => {
  res.json({ tenants: await tenantsFor(req.workspace.id) });
});
router.post('/:workspaceId/external-tenants', admin, async (req,res) => {
  res.status(201).json(await mapTenant({ providerId: req.body?.providerId, token: req.body?.token, userId: req.user.id, workspaceId: req.workspace.id }));
});
router.delete('/:workspaceId/external-tenants/:providerId', admin, async (req,res) => {
  res.json(await unmapTenant({ providerId: req.params.providerId, workspaceId: req.workspace.id }));
});
