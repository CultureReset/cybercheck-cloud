// Outbound messaging channels: SMS, email and push, through an operator-configured
// gateway. The platform speaks one small HTTP contract and does not embed any
// provider's API, so a Cloudflare-routed SMS relay, an email relay or a push
// service can sit behind it unchanged.
//
//   NEXTGENT_CHANNELS = [{ id, workspaceId, type: 'sms'|'email'|'push', baseUrl,
//                          apiKeyEnv | secretName, from? }]
//
//   POST {baseUrl}/send   Authorization: Bearer <credential>   Idempotency-Key: <task id>
//     { type, from, to, subject?, body }          ->  2xx { id }
//
// That contract is this platform's own; a deployed relay has to be adapted to it
// (or fronted by a small shim). Whether a given live relay honours it is a
// live-acceptance item, as is real delivery.
//
// Sending is an irreversible external act: a message task waits for approval of
// its exact content, is never repeated after an ambiguous outcome, honours the
// workspace's suppression list, and is metered.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { one, q } from './db.js';
import { resolveSecret } from './secrets.js';
import { badRequest, notFound, forbidden } from './errors.js';
import { enforceQuota, recordUsage } from './usage.js';
import { assertEntitled } from './billing.js';

const schema = z.array(z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  workspaceId: z.string().uuid(),
  type: z.enum(['sms', 'email', 'push']),
  baseUrl: z.string().url(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  secretName: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/).optional(),
  from: z.string().max(200).optional(),
}).strict()).max(50);

export function channelsFor(workspaceId) {
  const entries = schema.parse(JSON.parse(process.env.NEXTGENT_CHANNELS ?? '[]'));
  if (new Set(entries.map(e => e.id)).size !== entries.length) throw new Error('Duplicate channel IDs');
  for (const entry of entries) {
    const url = new URL(entry.baseUrl);
    if (Boolean(entry.apiKeyEnv) === Boolean(entry.secretName) || url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
      throw new Error('Invalid channel configuration');
    }
  }
  return entries.filter(e => e.workspaceId === workspaceId);
}

export function channelFor(workspaceId, id) {
  const channel = channelsFor(workspaceId).find(c => c.id === id);
  if (!channel) throw notFound('Channel is unavailable to this workspace');
  return channel;
}

export const listChannels = workspaceId => channelsFor(workspaceId).map(({ id, type }) => ({ id, type }));

const normalizeAddress = (type, address) => type === 'email' ? address.trim().toLowerCase() : address.trim();
export const addressHash = (type, address) => createHash('sha256').update(type + '\n' + normalizeAddress(type, address)).digest('hex');

const rules = {
  sms: input => /^\+[1-9]\d{6,14}$/.test(input.to) && input.body.length <= 1600,
  email: input => /^[^\s@<>"]{1,64}@[^\s@<>"]{1,255}\.[^\s@<>"]{2,}$/.test(input.to) && typeof input.subject === 'string' && input.subject.length >= 1 && input.subject.length <= 200 && input.body.length <= 20000 && !/[\r\n]/.test(input.subject + input.to),
  push: input => input.to.length >= 8 && input.to.length <= 500 && input.body.length <= 500 && (input.subject ?? '').length <= 100,
};

export function validateMessage(channel, input) {
  if (typeof input?.to !== 'string' || typeof input.body !== 'string' || !input.body.trim() ||
      (input.subject !== undefined && typeof input.subject !== 'string') || !rules[channel.type](input)) {
    throw badRequest(`Invalid ${channel.type} message`);
  }
}

export async function addSuppression({ workspaceId, userId, channelType, address, reason = 'manual' }) {
  if (!['sms', 'email', 'push'].includes(channelType) || typeof address !== 'string' || !address.trim() || address.length > 500 ||
      !['opt_out', 'bounce', 'manual'].includes(reason)) throw badRequest('Invalid suppression');
  await q(
    `insert into platform.message_suppressions(workspace_id,channel_type,address_hash,reason,created_by) values ($1,$2,$3,$4,$5) on conflict do nothing`,
    [workspaceId, channelType, addressHash(channelType, address), reason, userId]);
  return { suppressed: true };
}
export async function removeSuppression({ workspaceId, channelType, address }) {
  await q('delete from platform.message_suppressions where workspace_id=$1 and channel_type=$2 and address_hash=$3',
    [workspaceId, channelType, addressHash(channelType, address)]);
  return { suppressed: false };
}
export const listSuppressions = workspaceId => q(
  `select channel_type, left(address_hash, 12) as address_prefix, reason, created_at from platform.message_suppressions where workspace_id=$1 order by created_at desc limit 200`, [workspaceId]);

// Worker step. Returns a settle() outcome. A throw is treated by the worker as an
// unknown outcome (uncertain), because the request may have reached the relay.
export async function dispatchMessage(task) {
  const { channelId, to, subject, body } = task.input;
  let channel;
  try { channel = channelFor(task.workspace_id, channelId); } catch { return { state: 'failed', errorCode: 'channel_unavailable' }; }
  const suppressed = await one('select 1 from platform.message_suppressions where workspace_id=$1 and channel_type=$2 and address_hash=$3',
    [task.workspace_id, channel.type, addressHash(channel.type, to)]);
  if (suppressed) return { state: 'failed', errorCode: 'recipient_suppressed' };
  try { await assertEntitled(task.workspace_id, 'messaging.' + channel.type); } catch (error) {
    if (error.status === 402) return { state: 'failed', errorCode: 'not_entitled' };
    throw error;
  }
  const meter = channel.type + '.messages';
  try { await enforceQuota({ workspaceId: task.workspace_id, meter }); } catch (error) {
    if (error.status === 429) return { state: 'failed', errorCode: 'quota_exceeded' };
    throw error;
  }
  const key = channel.secretName ? await resolveSecret(task.workspace_id, channel.secretName) : process.env[channel.apiKeyEnv];
  if (!key) return { state: 'failed', errorCode: 'channel_credentials_missing' };
  const response = await fetch(channel.baseUrl.replace(/\/$/, '') + '/send', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'idempotency-key': task.id },
    body: JSON.stringify({ type: channel.type, from: channel.from ?? null, to, ...(subject !== undefined && { subject }), body }),
  });
  if (response.status >= 400 && response.status < 500) { await response.body?.cancel(); return { state: 'failed', errorCode: 'channel_rejected' }; }
  if (!response.ok) { await response.body?.cancel(); return { state: 'uncertain', errorCode: 'dispatch_outcome_unknown' }; }
  const id = (await response.json().catch(() => null))?.id;
  if (typeof id !== 'string' || !id || id.length > 200) return { state: 'uncertain', errorCode: 'channel_protocol_error' };
  await recordUsage({ workspaceId: task.workspace_id, meter, quantity: 1, detail: { channelId } });
  return { state: 'completed', result: { channelId, providerMessageId: id, acceptedByRelay: true } };
}
