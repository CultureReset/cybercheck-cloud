// Events.
//
// One app announces something happened; apps that subscribed hear about it.
// Written to an outbox first, so an app that is slow or down delays its own
// delivery and nobody else's.

import { randomUUID } from 'node:crypto';
import { q, one, tx } from './db.js';
import { badRequest } from './errors.js';
import { sign } from './tokens.js';
import { liveScope } from './oauth.js';
import { config } from './config.js';

const MAX_ATTEMPTS = 5;

export async function emit({ workspaceId, installationId, event, payload = {} }) {
  const declared = await one(
    `select 1 from platform.app_declared_events e
       join platform.installations i on i.app_version_id = e.app_version_id
      where i.id = $1 and e.event_id = $2 and e.direction = 'emits'`,
    [installationId, event]
  );
  // An app emitting an event it never declared is an app whose manifest no
  // longer describes it, which is the thing the manifest exists to prevent.
  if (!declared) throw badRequest(`This app did not declare that it emits "${event}"`);

  const row = await one(
    `insert into platform.event_outbox (workspace_id, installation_id, event, payload)
     values ($1, $2, $3, $4) returning id, event, created_at`,
    [workspaceId, installationId, event, JSON.stringify(payload)]
  );
  return { queued: row.id, event: row.event };
}

export async function subscribersFor({ workspaceId, event }) {
  return q(
    `select i.id as installation_id, a.app_id, a.data_namespace, e.path,
            coalesce(i.pinned_manifest -> 'runtime' ->> 'url',
                     i.pinned_manifest -> 'runtime' ->> 'base_url') as origin
       from platform.installations i
       join platform.apps a on a.id = i.app_row_id
       join platform.app_declared_events e
         on e.app_version_id = i.app_version_id and e.direction = 'subscribes'
       join platform.installation_permissions p
         on p.installation_id = i.id and p.permission_id = 'events.subscribe' and p.revoked_at is null
      where i.workspace_id = $1 and i.status = 'installed' and i.enabled and e.event_id = $2`,
    [workspaceId, event]
  );
}

// Drains the outbox once. Called on a timer by the server, and directly by the
// tests so that delivery is observable rather than eventual.
export async function deliverPending({ limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw badRequest('Invalid delivery limit');
  // Expansion and subscriber capture commit together. New subscribers do not receive old events.
  await tx(async db => {
    const outbox = await db.q(
      `select * from platform.event_outbox where expanded_at is null and delivered_at is null
        order by id for update skip locked limit $1`, [limit]
    );
    for (const item of outbox) {
      const subscribers = await subscribersFor({ workspaceId: item.workspace_id, event: item.event });
      for (const subscriber of subscribers) {
        if (subscriber.installation_id === item.installation_id) continue;
        await db.q(
          `insert into platform.event_deliveries(event_id, installation_id)
            values ($1, $2) on conflict do nothing`, [item.id, subscriber.installation_id]
        );
      }
      await db.q('update platform.event_outbox set expanded_at = now() where id = $1', [item.id]);
    }
  });

  let delivered = 0;
  let considered = 0;
  for (let i = 0; i < limit; i++) {
    const token = randomUUID();
    const delivery = await one(
      `with candidates as (
        select id from platform.event_deliveries
        where (state = 'queued' and next_attempt_at <= now())
           or (state = 'running' and lease_until < now())
        order by id for update skip locked limit 1
      )
      update platform.event_deliveries d set state = 'running', lease_token = $1,
        lease_until = now() + interval '60 seconds', attempts = attempts + 1
      from candidates where d.id = candidates.id returning d.*`,
      [token]
    );
    if (!delivery) break;
    considered++;
    const item = await one('select * from platform.event_outbox where id = $1', [delivery.event_id]);
    const subscriber = (await subscribersFor({ workspaceId: item.workspace_id, event: item.event }))
      .find(candidate => candidate.installation_id === delivery.installation_id);
    let state = 'cancelled';
    let error = null;
    if (subscriber) {
      try {
        await post(subscriber, { ...item, deliveryId: delivery.id });
        state = 'delivered';
        delivered++;
      } catch {
        state = delivery.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
        error = 'delivery_failed';
      }
    }
    await q(
      `update platform.event_deliveries set state = $3, last_error = $4,
        lease_token = null, lease_until = null,
        next_attempt_at = now() + ($5 * interval '1 second'),
        delivered_at = case when $3 = 'delivered' then now() else null end
        where id = $1 and lease_token = $2`,
      [delivery.id, token, state, error, Math.min(300, 2 ** delivery.attempts)]
    );
  }
  await q(
    `update platform.event_outbox o set delivered_at = now()
      where expanded_at is not null and delivered_at is null
        and not exists (
          select 1 from platform.event_deliveries d where d.event_id = o.id
            and d.state not in ('delivered','cancelled')
        )`
  );
  return { considered, delivered };
}

async function post(subscriber, item) {
  if (!subscriber.origin) throw new Error('no hosted runtime');
  const scope = await liveScope(subscriber.installation_id);
  const { token } = await sign({
    sub: `installation:${subscriber.installation_id}`,
    aud: subscriber.app_id,
    inst: subscriber.installation_id,
    ws: item.workspace_id,
    ns: subscriber.data_namespace,
    scope,
  }, { ttlSeconds: 60 });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.appCallTimeoutMs);
  try {
    const response = await fetch(new URL(subscriber.path, subscriber.origin), {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json', authorization: `Bearer ${token}`,
        'idempotency-key': `nextgent-event-${item.deliveryId}`,
      },
      body: JSON.stringify({ id: String(item.deliveryId), eventId: String(item.id), event: item.event, payload: item.payload, at: item.created_at }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } finally {
    clearTimeout(timer);
  }
}
