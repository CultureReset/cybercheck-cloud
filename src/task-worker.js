import { one, q, tx } from './db.js';
import { claimTasks, settleTask } from './task-queue.js';
import { runAgentRead } from './agent-tools.js';
import { dispatchPhysical } from './physical.js';
import { dispatchMessage } from './channels.js';
import { dispatchRuntime, runtimeFor, runtimeCredential } from '../adapters/runtime-registry.js';

async function validateSource(task) {
  const workspace = await one("select id from platform.workspaces where id = $1 and status = 'active'", [task.workspace_id]);
  if (!workspace || (!task.installation_id && !task.requested_by)) return false;
  if (task.requested_by) {
    const membership = await one(
      `select m.role from platform.workspaces w
        join platform.organizations o on o.id=w.organization_id and o.status='active'
        join platform.org_members m on m.organization_id=o.id
        join platform.users u on u.id=m.user_id and u.status='active'
        where w.id=$1 and m.user_id=$2`, [task.workspace_id,task.requested_by]
    );
    if (!membership || (!task.installation_id && !['owner','admin'].includes(membership.role))) return false;
  }
  if (!task.installation_id) return true;
  return Boolean(await one(
    `select 1 from platform.installations i
      join platform.installation_permissions p on p.installation_id = i.id
      where i.id = $1 and i.workspace_id = $2 and i.status = 'installed' and i.enabled
        and p.permission_id = 'tasks.schedule' and p.revoked_at is null`,
    [task.installation_id, task.workspace_id]
  ));
}

async function notification(task) {
  return tx(async db => {
    // Locking the task prevents a stale worker from producing an effect after recovery.
    const active = await db.one(
      'select id from platform.tasks where id = $1 and lease_token = $2 for update',
      [task.id, task.lease_token]
    );
    if (!active) return;
    const item = await db.one(
      `insert into platform.notifications(workspace_id,task_id,installation_id,title,body)
        values ($1,$2,$3,$4,$5) on conflict(task_id) do update set task_id = excluded.task_id returning id`,
      [task.workspace_id, task.id, task.installation_id, task.input.title, task.input.body]
    );
    await settleTask(db, task, { state: 'completed', result: { notificationId: item.id } });
  });
}

export async function workTasks({ limit = 10 } = {}) {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const [task] = await claimTasks(1);
    if (!task) break;
    processed++;
    if (!task.external_id && !(await validateSource(task))) {
      await tx(db => settleTask(db, task, { state: 'cancelled', errorCode: 'source_disabled' }));
      continue;
    }
    try {
      if (task.kind === 'notification') {
        // A grant revoked after scheduling prevents delivery.
        if (task.installation_id) {
          const grant = await one(
            "select 1 from platform.installation_permissions where installation_id = $1 and permission_id = 'notifications.create' and revoked_at is null",
            [task.installation_id]
          );
          if (!grant) {
            await tx(db => settleTask(db, task, { state: 'cancelled', errorCode: 'notification_permission_revoked' }));
            continue;
          }
        }
        await notification(task);
        continue;
      }
      if (task.kind === 'agent_read') {
        const device = await one(
          `select id, workspace_id, kind, capabilities from platform.devices
            where id = $1 and workspace_id = $2 and kind = 'agent' and revoked_at is null`,
          [task.input.deviceId, task.workspace_id]
        );
        if (!device) throw new Error('device_unavailable');
        const result = await runAgentRead(device, task.input.capability);
        await tx(db => settleTask(db, task, { state: 'completed', result }));
        continue;
      }
      if (task.kind === 'message') {
        // A throw below is an unknown outcome and is handled as uncertain, never retried.
        const outcome = await dispatchMessage(task);
        await tx(db => settleTask(db, task, outcome));
        continue;
      }
      if (task.kind === 'physical_action') {
        // Computed outside the transaction: the gateway call must not hold a connection open.
        const outcome = await dispatchPhysical(task);
        await tx(db => settleTask(db, task, outcome));
        continue;
      }
      // Validate credentials before crossing the remote dispatch boundary.
      const runtime = runtimeFor(task.workspace_id, task.input.runtimeId);
      if (!(await runtimeCredential(runtime))) {
        await tx(db => settleTask(db, task, { state: 'failed', errorCode: 'runtime_credentials_missing' }));
        continue;
      }
      const result = await dispatchRuntime(task);
      await tx(db => settleTask(db, task, result));
    } catch {
      const state = ['runtime', 'message'].includes(task.kind) && !task.external_id ? 'uncertain'
        : task.attempts >= task.max_attempts ? 'failed' : 'queued';
      await tx(db => settleTask(db, task, {
        state, errorCode: state === 'uncertain' ? 'dispatch_outcome_unknown' : 'operation_failed',
        delaySeconds: Math.min(300, 2 ** task.attempts),
      }));
    }
  }
  return { processed };
}
