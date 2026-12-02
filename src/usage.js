// Usage ledger and quotas. A meter is a named counter ("model.requests",
// "model.tokens", "sms.messages"). Quotas are per workspace, per meter, per
// calendar period (UTC day or month). Absent quota means unlimited.

import { q, one } from './db.js';
import { badRequest, tooManyRequests } from './errors.js';

const meterName = /^[a-z][a-z0-9._-]{0,63}$/;
const periodStart = period => period === 'month'
  ? `date_trunc('month', now() at time zone 'utc') at time zone 'utc'`
  : `date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;

export async function recordUsage({ workspaceId, meter, quantity = 1, detail = {} }) {
  if (!meterName.test(meter) || !Number.isSafeInteger(quantity) || quantity < 0) throw badRequest('Invalid usage record');
  await q('insert into platform.usage_events(workspace_id,meter,quantity,detail) values($1,$2,$3,$4)',
    [workspaceId, meter, quantity, JSON.stringify(detail)]);
}

export async function usedInPeriod(workspaceId, meter, period) {
  const row = await one(
    `select coalesce(sum(quantity),0)::bigint as used from platform.usage_events
      where workspace_id=$1 and meter=$2 and at >= ${periodStart(period)}`,
    [workspaceId, meter]
  );
  return Number(row.used);
}

export async function setQuota({ workspaceId, meter, period, limit }) {
  if (!meterName.test(meter) || !['day', 'month'].includes(period) || !Number.isSafeInteger(limit) || limit < 0) {
    throw badRequest('Invalid quota');
  }
  await q(
    `insert into platform.quotas(workspace_id,meter,period,quota_limit) values($1,$2,$3,$4)
      on conflict(workspace_id,meter,period) do update set quota_limit=excluded.quota_limit, updated_at=now()`,
    [workspaceId, meter, period, limit]
  );
  return { meter, period, limit };
}

export async function removeQuota({ workspaceId, meter, period }) {
  await q('delete from platform.quotas where workspace_id=$1 and meter=$2 and period=$3', [workspaceId, meter, period]);
  return { removed: { meter, period } };
}

// Throws 429 when recording `quantity` more would exceed any quota on the meter.
// Checking happens before the work, recording after it with the true amount, so
// a request already admitted may overshoot by at most its own size.
export async function enforceQuota({ workspaceId, meter, quantity = 1 }) {
  const quotas = await q('select period,quota_limit from platform.quotas where workspace_id=$1 and meter=$2', [workspaceId, meter]);
  for (const quota of quotas) {
    const used = await usedInPeriod(workspaceId, meter, quota.period);
    if (used + quantity > Number(quota.quota_limit)) {
      throw tooManyRequests(`The ${quota.period} quota for ${meter} is exhausted`, {
        meter, period: quota.period, limit: Number(quota.quota_limit), used,
      });
    }
  }
}

export async function usageSummary(workspaceId) {
  const quotas = await q('select meter,period,quota_limit from platform.quotas where workspace_id=$1 order by meter,period', [workspaceId]);
  const meters = await q(
    `select meter,
       coalesce(sum(quantity) filter (where at >= ${periodStart('day')}),0)::bigint as day,
       coalesce(sum(quantity) filter (where at >= ${periodStart('month')}),0)::bigint as month
       from platform.usage_events where workspace_id=$1 group by meter order by meter`, [workspaceId]);
  return {
    meters: meters.map(m => ({ meter: m.meter, day: Number(m.day), month: Number(m.month) })),
    quotas: quotas.map(x => ({ meter: x.meter, period: x.period, limit: Number(x.quota_limit) })),
  };
}
