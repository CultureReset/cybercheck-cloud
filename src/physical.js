// Physical execution: dispatch an approved action to a paired executor device
// (Android phone, Ghost computer) and accept only signed, evidence-bearing receipts.
//
// The task platform's completed/done means "the executor said so". This module
// adds the independent part: a receipt is signed by the executor's own Ed25519
// key over the action id, the approved input hash, a one-time nonce, the outcome
// and the SHA-256 of the evidence, so a receipt cannot be forged by the platform's
// network path, replayed for another action, or attached to different evidence.

import { createPublicKey, randomBytes, verify as cryptoVerify, createHash } from 'node:crypto';
import { one, q, tx } from './db.js';
import { inputHash } from './task-queue.js';
import { badRequest, forbidden, notFound, conflict } from './errors.js';
import { putFile } from './files.js';
import { gatewayApproval } from './approval-gateway.js';

const ACTION_TTL_MINUTES = 10;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const receiptStatement = ({ actionId, inputHash: hash, nonce, outcome, evidenceSha256, observedAt }) =>
  Buffer.from(`nextgent-receipt-v1\n${actionId}\n${hash}\n${nonce}\n${outcome}\n${evidenceSha256}\n${observedAt}`);

// Called when a physical task is submitted: the target must be a live executor in
// this workspace that has been granted this action.
export async function assertExecutorCan(workspaceId, deviceId, action) {
  const device = await one(
    `select id, capabilities from platform.devices where id=$1 and workspace_id=$2 and kind='executor' and revoked_at is null`,
    [deviceId, workspaceId]);
  if (!device) throw notFound('No active executor by that ID');
  if (!device.capabilities.includes(action)) throw forbidden('This executor has not been granted that action');
  return device;
}

// Worker step. Creating the action row is local and idempotent (one per task),
// so repeating it after an interruption is safe, unlike a remote create.
export async function dispatchPhysical(task) {
  const { deviceId, action, params } = task.input;
  if (!task.external_id) {
    const device = await one(
      `select id, capabilities from platform.devices where id=$1 and workspace_id=$2 and kind='executor' and revoked_at is null`,
      [deviceId, task.workspace_id]);
    if (!device || !device.capabilities.includes(action)) return { state: 'failed', errorCode: 'executor_unavailable' };
    const hash = inputHash(task.input);
    const gate = await gatewayApproval({ task, deviceId, action, inputHash: hash });
    if (gate.required && !gate.approved) return { state: 'failed', errorCode: 'gateway_denied' };
    const created = await one(
      `insert into platform.physical_actions(workspace_id,task_id,device_id,action,params,input_hash,nonce,expires_at)
        values ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(mins => $8))
        on conflict (task_id) do update set task_id = excluded.task_id returning id`,
      [task.workspace_id, task.id, deviceId, action, JSON.stringify(params ?? {}), hash, randomBytes(18).toString('base64url'), ACTION_TTL_MINUTES]);
    return { state: 'waiting_external', externalId: created.id, delaySeconds: 3 };
  }
  const row = await one('select a.*, d.revoked_at from platform.physical_actions a join platform.devices d on d.id=a.device_id where a.id=$1 and a.workspace_id=$2',
    [task.external_id, task.workspace_id]);
  if (!row) return { state: 'uncertain', errorCode: 'action_record_missing' };
  const receipt = await one('select * from platform.action_receipts where action_id=$1', [row.id]);
  if (row.state === 'succeeded' && receipt) {
    return { state: 'completed', result: { verified: true, receiptId: receipt.id, actionId: row.id, outcome: 'succeeded',
      evidence: { kind: receipt.evidence_kind, sha256: receipt.evidence_sha256, fileId: receipt.evidence_file_id, observedAt: receipt.observed_at } } };
  }
  if (row.state === 'failed') return { state: 'failed', errorCode: 'physical_action_failed',
    result: { verified: true, receiptId: receipt?.id ?? null, outcome: 'failed' } };
  if (row.state === 'cancelled' || row.state === 'expired') return { state: row.state === 'cancelled' ? 'cancelled' : 'uncertain', errorCode: 'physical_action_' + row.state };
  if (row.revoked_at && row.state === 'dispatched') {
    await q("update platform.physical_actions set state='cancelled' where id=$1 and state='dispatched'", [row.id]);
    return { state: 'failed', errorCode: 'device_revoked' };
  }
  if (new Date(row.expires_at) < new Date()) {
    // Never picked up: nothing happened, so it is safe to say failed. Picked up
    // but never reported: the physical outcome is unknown, so say uncertain.
    const wasLeased = row.state === 'leased';
    await q("update platform.physical_actions set state='expired' where id=$1 and state in ('dispatched','leased')", [row.id]);
    return wasLeased ? { state: 'uncertain', errorCode: 'physical_action_expired' } : { state: 'failed', errorCode: 'executor_did_not_pick_up' };
  }
  return { state: 'waiting_external', delaySeconds: 3 };
}

export async function leaseNext(device) {
  return tx(async db => {
    const action = await db.one(
      `select * from platform.physical_actions where device_id=$1 and state='dispatched' and expires_at > now()
        order by created_at limit 1 for update skip locked`, [device.id]);
    if (!action) return { action: null };
    // Re-check at lease time: a capability removed since dispatch must not run.
    const live = await db.one('select capabilities from platform.devices where id=$1 and revoked_at is null', [device.id]);
    if (!live || !live.capabilities.includes(action.action)) {
      await db.q("update platform.physical_actions set state='cancelled' where id=$1", [action.id]);
      return { action: null };
    }
    await db.q("update platform.physical_actions set state='leased', leased_at=now() where id=$1", [action.id]);
    return { action: { id: action.id, action: action.action, params: action.params, inputHash: action.input_hash,
      nonce: action.nonce, expiresAt: action.expires_at } };
  });
}

export async function submitReceipt({ device, actionId, body }) {
  if (!uuid.test(actionId)) throw notFound('No such action');
  const { outcome, evidence, observedAt, signature } = body ?? {};
  if (!['succeeded', 'failed'].includes(outcome) || typeof signature !== 'string' || signature.length > 200 ||
      !evidence || typeof evidence !== 'object' || typeof evidence.kind !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(evidence.kind) ||
      !/^[a-f0-9]{64}$/.test(evidence.sha256 ?? '') || (evidence.summary !== undefined && (typeof evidence.summary !== 'string' || evidence.summary.length > 500)) ||
      typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))) {
    throw badRequest('A receipt needs outcome, evidence {kind, sha256}, observedAt and signature');
  }
  let bytes = null;
  if (evidence.base64 !== undefined) {
    if (typeof evidence.base64 !== 'string' || evidence.base64.length > 400_000) throw badRequest('Evidence file is too large');
    bytes = Buffer.from(evidence.base64, 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== evidence.sha256) throw badRequest('Evidence bytes do not match the signed hash');
  }
  const action = await one('select * from platform.physical_actions where id=$1 and device_id=$2 and workspace_id=$3', [actionId, device.id, device.workspace_id]);
  if (!action) throw notFound('No such action');
  if (action.state === 'cancelled') throw conflict('This action was cancelled');
  if (await one('select 1 from platform.action_receipts where action_id=$1', [actionId])) throw conflict('This action already has a receipt');
  const key = await one('select public_key from platform.devices where id=$1', [device.id]);
  let valid = false;
  try {
    valid = Boolean(key?.public_key) && cryptoVerify(null, receiptStatement({ actionId, inputHash: action.input_hash, nonce: action.nonce,
      outcome, evidenceSha256: evidence.sha256, observedAt }), createPublicKey(key.public_key), Buffer.from(signature, 'base64'));
  } catch { valid = false; }
  if (!valid) throw forbidden('The receipt signature is not valid for this action and device');
  const observed = Date.parse(observedAt);
  if (observed < Date.parse(action.created_at) - 60_000 || observed > Date.now() + 5 * 60_000) {
    throw badRequest('observedAt is outside the window in which this action could have run');
  }
  const late = action.state === 'expired';
  const file = bytes ? await putFile({ workspaceId: device.workspace_id, name: `evidence-${actionId}`, base64: evidence.base64 }) : null;
  const receipt = await tx(async db => {
    const row = await db.one(
      `insert into platform.action_receipts(workspace_id,action_id,outcome,evidence_kind,evidence_sha256,evidence_summary,evidence_file_id,observed_at,signature,late)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, late`,
      [device.workspace_id, actionId, outcome, evidence.kind, evidence.sha256, evidence.summary ?? null, file?.id ?? null, observedAt, signature, late]);
    await db.q('update platform.physical_actions set state=$2 where id=$1', [actionId, outcome]);
    // A verified late receipt settles a task that was left uncertain by the deadline.
    if (late) {
      const state = outcome === 'succeeded' ? 'completed' : 'failed';
      await db.q(
        `update platform.tasks set state=$2, error_code=$3, result=$4, updated_at=now()
          where id=$1 and state='uncertain' and error_code='physical_action_expired'`,
        [action.task_id, state, outcome === 'failed' ? 'physical_action_failed' : null,
          JSON.stringify({ verified: true, late: true, receiptId: row.id, outcome })]);
    }
    return row;
  });
  return { receiptId: receipt.id, verified: true, late };
}
