// Plans, subscriptions and entitlements.
//
// Plans are defined by the operator. Assigning a plan to a workspace records the
// subscription and rewrites that workspace's quotas from the plan's limits, so the
// same usage ledger that meters work also enforces the plan. Features gate
// optional capabilities. Enforcement of features is opt-in
// (NEXTGENT_ENFORCE_ENTITLEMENTS=true) so a deployment without billing is unaffected.
//
// Payment collection is NOT here. A payment provider reports subscription state to
// POST /v1/billing/webhook (HMAC-signed, replay-protected); connecting a real
// provider and its signature scheme is a live-acceptance item.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { q, one, tx } from './db.js';
import { badRequest, forbidden, PlatformError } from './errors.js';

const planId = /^[a-z][a-z0-9_-]{0,39}$/;
const meter = /^[a-z][a-z0-9._-]{0,63}$/;
export const enforcing = () => process.env.NEXTGENT_ENFORCE_ENTITLEMENTS === 'true';

export function validatePlan({ id, name, entitlements }) {
  const features = entitlements?.features ?? [], limits = entitlements?.limits ?? [];
  if (!planId.test(id ?? '') || typeof name !== 'string' || !name.trim() || name.length > 80 || !Array.isArray(features) || features.length > 50 ||
      features.some(f => typeof f !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(f)) || !Array.isArray(limits) || limits.length > 50 ||
      limits.some(l => !meter.test(l?.meter ?? '') || !['day', 'month'].includes(l.period) || !Number.isSafeInteger(l.limit) || l.limit < 0)) {
    throw badRequest('Invalid plan');
  }
  return { id, name: name.trim(), entitlements: { features: [...new Set(features)], limits } };
}

export async function upsertPlan(plan) {
  const p = validatePlan(plan);
  await q(`insert into platform.plans(id,name,entitlements) values ($1,$2,$3)
            on conflict (id) do update set name=excluded.name, entitlements=excluded.entitlements`, [p.id, p.name, JSON.stringify(p.entitlements)]);
  return p;
}

// Records the subscription and replaces this workspace's quotas with the plan's limits.
export async function assignPlan({ workspaceId, planId: id, status = 'active', periodEnd = null, externalRef = null }, db = null) {
  if (!db) return tx(client => assignPlan({ workspaceId, planId: id, status, periodEnd, externalRef }, client));
  if (!['active', 'trialing', 'past_due', 'canceled'].includes(status) || (periodEnd !== null && !Number.isFinite(Date.parse(periodEnd)))) throw badRequest('Invalid subscription');
  const plan = await db.one('select * from platform.plans where id=$1', [id]);
  if (!plan) throw badRequest('No such plan');
  await db.q(
    `insert into platform.subscriptions(workspace_id,plan_id,status,period_end,external_ref) values ($1,$2,$3,$4,$5)
      on conflict (workspace_id) do update set plan_id=excluded.plan_id,status=excluded.status,period_end=excluded.period_end,
        external_ref=excluded.external_ref,updated_at=now()`, [workspaceId, id, status, periodEnd, externalRef]);
  await db.q('delete from platform.quotas where workspace_id=$1', [workspaceId]);
  // A lapsed subscription keeps its quotas at zero for the plan's metered work rather than lifting limits.
  const lapsed = ['canceled', 'past_due'].includes(status);
  for (const limit of plan.entitlements.limits) {
    await db.q('insert into platform.quotas(workspace_id,meter,period,quota_limit) values ($1,$2,$3,$4)',
      [workspaceId, limit.meter, limit.period, lapsed ? 0 : limit.limit]);
  }
  return { workspaceId, planId: id, status };
}

export async function entitlementsFor(workspaceId) {
  const row = await one(
    `select s.status, s.period_end, p.id as plan_id, p.entitlements from platform.subscriptions s join platform.plans p on p.id=s.plan_id where s.workspace_id=$1`, [workspaceId]);
  const live = row && ['active', 'trialing'].includes(row.status) && (!row.period_end || new Date(row.period_end) > new Date());
  return { planId: row?.plan_id ?? null, status: row?.status ?? null, live: Boolean(live), features: live ? row.entitlements.features : [] };
}

export async function hasEntitlement(workspaceId, feature) {
  if (!enforcing()) return true;
  return (await entitlementsFor(workspaceId)).features.includes(feature);
}

export async function assertEntitled(workspaceId, feature) {
  if (!(await hasEntitlement(workspaceId, feature))) {
    throw new PlatformError(402, 'payment_required', `This workspace's plan does not include ${feature}`, { feature });
  }
}

// -- signed webhook intake -----------------------------------------------------

export async function handleBillingWebhook({ rawBody, signature, now = Date.now() }) {
  const secret = process.env.NEXTGENT_BILLING_WEBHOOK_SECRET;
  if (!secret) throw new PlatformError(404, 'not_found', 'No such route');
  const expected = createHmac('sha256', secret).update(rawBody ?? Buffer.alloc(0)).digest('hex');
  const given = /^sha256=([a-f0-9]{64})$/.exec(signature ?? '')?.[1];
  if (!given || !timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))) throw forbidden('Invalid webhook signature');
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw badRequest('Webhook body must be JSON'); }
  if (typeof event.eventId !== 'string' || !event.eventId || event.eventId.length > 200 || event.type !== 'subscription.updated' ||
      typeof event.workspaceId !== 'string' || typeof event.planId !== 'string' || !Number.isFinite(event.timestamp) ||
      Math.abs(now - event.timestamp) > 5 * 60_000) throw badRequest('Invalid or stale webhook event');
  return tx(async db => {
    const fresh = await db.one('insert into platform.billing_events(event_id) values ($1) on conflict do nothing returning event_id', [event.eventId]);
    if (!fresh) return { duplicate: true };
    if (!(await db.one("select 1 from platform.workspaces where id=$1 and status='active'", [event.workspaceId]))) throw badRequest('Unknown workspace');
    await assignPlan({ workspaceId: event.workspaceId, planId: event.planId, status: event.status, periodEnd: event.periodEnd ?? null, externalRef: event.externalRef ?? null }, db);
    return { applied: true };
  });
}
