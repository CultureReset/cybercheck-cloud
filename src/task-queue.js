import { randomUUID, createHash } from 'node:crypto';
import { q, one, tx } from './db.js';
import { badRequest, conflict, forbidden, notFound } from './errors.js';

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    : value;
export const inputHash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export async function submitTask({
  workspaceId, installationId = null, userId = null, kind, input,
  idempotencyKey, runAt = new Date().toISOString(),
}, db = null) {
  if (!db) return tx(client => submitTask({ workspaceId, installationId, userId, kind, input, idempotencyKey, runAt }, client));
  if (!['notification', 'agent_read', 'runtime', 'physical_action', 'message'].includes(kind) ||
      typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200 ||
      !input || typeof input !== 'object' || Array.isArray(input) ||
      !Number.isFinite(Date.parse(runAt))) throw badRequest('Invalid task request');
  const state = ['runtime', 'physical_action', 'message'].includes(kind) ? 'awaiting_approval' : 'queued';
  const row = await db.one(
    `insert into platform.tasks(workspace_id, installation_id, requested_by, kind, input, idempotency_key, state, run_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict(workspace_id, idempotency_key) do nothing returning *`,
    [workspaceId, installationId, userId, kind, JSON.stringify(input), idempotencyKey, state, runAt]
  );
  if (row) {
    await db.q('insert into platform.task_history(task_id,state) values ($1,$2)', [row.id, state]);
    return row;
  }
  const previous = await db.one(
    'select * from platform.tasks where workspace_id = $1 and idempotency_key = $2',
    [workspaceId, idempotencyKey]
  );
  if (previous.kind !== kind || previous.installation_id !== installationId ||
      previous.requested_by !== userId || inputHash(previous.input) !== inputHash(input)) {
    throw conflict('The idempotency key belongs to another task request');
  }
  return previous;
}

export async function taskFor(workspaceId, taskId) {
  const row = await one('select * from platform.tasks where workspace_id = $1 and id = $2', [workspaceId, taskId]);
  if (!row) throw notFound('No such task');
  return row;
}

export async function approveTask({ workspaceId, taskId, userId, expectedHash }) {
  return tx(async db => {
    const task = await db.one(
      'select * from platform.tasks where workspace_id = $1 and id = $2 for update',
      [workspaceId, taskId]
    );
    if (!task) throw notFound('No such task');
    if (task.state !== 'awaiting_approval') throw conflict('Task is not awaiting approval');
    if (expectedHash !== inputHash(task.input)) throw conflict('Review the current task input before approving');
    await db.q("update platform.tasks set state = 'queued', updated_at = now() where id = $1", [taskId]);
    await db.q(
      "insert into platform.task_history(task_id,state,detail) values ($1,'queued',$2)",
      [taskId, JSON.stringify({ approvedBy: userId, inputHash: expectedHash })]
    );
    return { approved: taskId };
  });
}

export async function cancelTask({ workspaceId, taskId, installationId, userId }) {
  return tx(async db => {
    const task = await db.one(
      'select * from platform.tasks where workspace_id = $1 and id = $2 for update', [workspaceId, taskId]
    );
    if (!task) throw notFound('No such task');
    if (installationId && task.installation_id !== installationId) throw forbidden('This task belongs to another application');
    if (!['queued', 'awaiting_approval'].includes(task.state)) {
      throw conflict('Only a task awaiting dispatch can be cancelled here');
    }
    await db.q("update platform.tasks set state = 'cancelled', updated_at = now() where id = $1", [taskId]);
    await db.q(
      "insert into platform.task_history(task_id,state,detail) values ($1,'cancelled',$2)",
      [taskId, JSON.stringify({ cancelledBy: userId ?? installationId })]
    );
    return { cancelled: taskId };
  });
}

export async function claimTasks(limit = 10) {
  // Remote creation cannot be safely repeated after an ambiguous dispatch.
  await q(
    `with expired as (
      update platform.tasks set state = 'uncertain', error_code = 'dispatch_interrupted',
        lease_token = null, lease_until = null, updated_at = now()
        where state = 'running' and lease_until < now() and kind in ('runtime','message') and external_id is null
        returning id
    )
    insert into platform.task_history(task_id,state,detail)
      select id,'uncertain','{"errorCode":"dispatch_interrupted"}'::jsonb from expired`
  );
  const token = randomUUID();
  return q(
    `with candidates as (
      select id from platform.tasks where
        (state in ('queued','waiting_external') and run_at <= now()) or
        (state = 'running' and lease_until < now() and (kind not in ('runtime','message') or external_id is not null))
      order by run_at,id for update skip locked limit $1
    )
    update platform.tasks t set state = 'running', lease_token = $2,
      lease_until = now() + interval '90 seconds', attempts = attempts + 1, updated_at = now()
    from candidates where t.id = candidates.id returning t.*`,
    [limit, token]
  );
}

export async function settleTask(db, task, { state, result = null, errorCode = null, externalId = null, delaySeconds = 0 }) {
  const row = await db.one(
    `update platform.tasks set state = $3, result = $4, error_code = $5,
      external_id = coalesce($6,external_id), lease_token = null, lease_until = null,
      run_at = now() + ($7 * interval '1 second'), updated_at = now()
      where id = $1 and lease_token = $2 returning id`,
    [task.id, task.lease_token, state, JSON.stringify(result), errorCode, externalId, delaySeconds]
  );
  if (!row) throw conflict('Task lease has expired');
  await db.q('insert into platform.task_history(task_id,state,detail) values ($1,$2,$3)',
    [task.id, state, JSON.stringify({ errorCode, externalId })]);
}

export async function reconcileTask({workspaceId,taskId,userId,externalId,confirmedNoRemoteJob=false}) {
  if (externalId !== undefined && (typeof externalId !== 'string' || !externalId || externalId.length > 200)) {
    throw badRequest('Invalid external task identifier');
  }
  if (Boolean(externalId) === Boolean(confirmedNoRemoteJob)) {
    throw badRequest('Attach an existing remote job or confirm that no remote job was created');
  }
  return tx(async db => {
    const task = await db.one(
      'select * from platform.tasks where workspace_id=$1 and id=$2 for update',
      [workspaceId,taskId]
    );
    if (!task) throw notFound('No such task');
    if (task.state !== 'uncertain' || !['runtime', 'message'].includes(task.kind)) throw conflict('Only uncertain runtime or message tasks require reconciliation');
    // A runtime job is polled to completion; a message has nothing to poll, so confirming
    // that the relay did send it (with the provider's id) settles it as completed.
    const state = task.kind === 'message' ? (externalId ? 'completed' : 'cancelled') : (externalId ? 'waiting_external' : 'cancelled');
    await db.q(
      `update platform.tasks set state=$2,external_id=coalesce($3,external_id),run_at=now(),
        error_code=null,updated_at=now() where id=$1`, [taskId,state,externalId ?? null]
    );
    await db.q(
      'insert into platform.task_history(task_id,state,detail) values ($1,$2,$3)',
      [taskId,state,JSON.stringify({reconciledBy:userId,externalId:externalId ?? null,confirmedNoRemoteJob})]
    );
    return {reconciled:taskId,state};
  });
}
