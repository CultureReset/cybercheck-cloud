import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { connect, close, q, one, tx } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { submitTask } from '../src/task-queue.js';
import { createServer } from '../src/http/server.js';
import { storeSecret, resolveSecret, rotateSecrets } from '../src/secrets.js';
import { recordUsage, enforceQuota, setQuota, usageSummary } from '../src/usage.js';

test('production reliability: quotas, row-level security, key rotation, metrics', { timeout: 30000 }, async t => {
  await connect();
  const uid = randomUUID();
  const a = await register({ name: 'A', email: 'a-' + uid + '@example.test', password: 'reliability-password-1', organizationName: 'A ' + uid });
  const b = await register({ name: 'B', email: 'b-' + uid + '@example.test', password: 'reliability-password-2', organizationName: 'B ' + uid });
  const session = await createSession(a.user.id);
  const server = createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await close();
    for (const name of ['NEXTGENT_SECRET_KEY', 'NEXTGENT_SECRET_KEY_PREVIOUS', 'NEXTGENT_METRICS_TOKEN']) delete process.env[name];
  });

  await t.test('quotas count the ledger per workspace and meter, and reject before work is done', async () => {
    await setQuota({ workspaceId: a.workspace.id, meter: 'model.requests', period: 'day', limit: 2 });
    await enforceQuota({ workspaceId: a.workspace.id, meter: 'model.requests' });
    await recordUsage({ workspaceId: a.workspace.id, meter: 'model.requests' });
    await recordUsage({ workspaceId: a.workspace.id, meter: 'model.requests' });
    await assert.rejects(enforceQuota({ workspaceId: a.workspace.id, meter: 'model.requests' }),
      error => error.status === 429 && error.detail.used === 2 && error.detail.limit === 2);
    // Another workspace, and another meter, are unaffected.
    await enforceQuota({ workspaceId: b.workspace.id, meter: 'model.requests' });
    await enforceQuota({ workspaceId: a.workspace.id, meter: 'sms.messages' });
    const summary = await usageSummary(a.workspace.id);
    assert.deepEqual(summary.meters, [{ meter: 'model.requests', day: 2, month: 2 }]);
    const response = await fetch(base + '/v1/workspaces/' + a.workspace.id + '/usage', { headers: { authorization: 'Bearer ' + session.token } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).quotas[0].limit, 2);
    // A workspace administrator cannot raise their own limit over HTTP.
    const raise = await fetch(base + '/v1/workspaces/' + a.workspace.id + '/quotas/model.requests/day', {
      method: 'PUT', headers: { authorization: 'Bearer ' + session.token, 'content-type': 'application/json' }, body: JSON.stringify({ limit: 1e9 }),
    });
    assert.equal(raise.status, 404);
  });

  await t.test('every table with a workspace_id has a tenant policy, and the restricted role sees one workspace', async () => {
    const unprotected = await q(
      `select c.table_name from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
        where c.table_schema = 'platform' and c.column_name = 'workspace_id' and x.table_type = 'BASE TABLE'
          and not exists (select 1 from pg_policies p where p.schemaname = 'platform' and p.tablename = c.table_name and p.policyname = 'tenant_isolation')`);
    assert.deepEqual(unprotected, []);
    await submitTask({ workspaceId: a.workspace.id, kind: 'notification', input: { title: 't', body: '' }, idempotencyKey: 'for-a' });
    await submitTask({ workspaceId: b.workspace.id, kind: 'notification', input: { title: 't', body: '' }, idempotencyKey: 'for-b' });
    const asTenant = (workspaceId, fn) => tx(async db => {
      await db.q('set local role nextgent_tenant');
      if (workspaceId) await db.q("select set_config('nextgent.workspace_id', $1, true)", [workspaceId]);
      const result = await fn(db);
      throw Object.assign(new Error('rollback'), { result });
    }).catch(error => { if (error.message === 'rollback') return error.result; throw error; });
    const titles = await asTenant(a.workspace.id, db => db.q('select idempotency_key from platform.tasks order by 1'));
    assert.deepEqual(titles.map(r => r.idempotency_key), ['for-a']);
    assert.deepEqual(await asTenant(null, db => db.q('select id from platform.tasks')), []);
    await assert.rejects(asTenant(a.workspace.id, db => db.q(
      "insert into platform.tasks(workspace_id,kind,input,idempotency_key,state) values ($1,'notification','{}','forged','queued')", [b.workspace.id])), /row-level security/);
    // Updates and deletes silently see no foreign rows.
    const touched = await asTenant(a.workspace.id, db => db.q("update platform.tasks set attempts=99 where workspace_id=$1 returning id", [b.workspace.id]));
    assert.deepEqual(touched, []);
    // The restricted role has no access to identity or catalog tables.
    await assert.rejects(asTenant(a.workspace.id, db => db.q('select * from platform.users')), /permission denied/);
  });

  await t.test('secret keys rotate without a flag day and a missing old key changes nothing', async () => {
    const oldKey = '1'.repeat(64), newKey = '2'.repeat(64);
    process.env.NEXTGENT_SECRET_KEY = oldKey;
    await storeSecret(a.workspace.id, 'rotating', 'value-one');
    await storeSecret(b.workspace.id, 'rotating', 'value-two');
    const before = await one('select key_id from platform.secrets where workspace_id=$1 and name=$2', [a.workspace.id, 'rotating']);
    process.env.NEXTGENT_SECRET_KEY = newKey;
    await assert.rejects(resolveSecret(a.workspace.id, 'rotating'), error => error.code === 'secret_key_unavailable');
    assert.deepEqual(await one("select count(*)::int as n from platform.secrets where key_id is not distinct from $1", [before.key_id]), { n: 2 });
    await assert.rejects(rotateSecrets(), error => error.code === 'secret_key_unavailable');
    assert.equal((await one('select key_id from platform.secrets where workspace_id=$1 and name=$2', [a.workspace.id, 'rotating'])).key_id, before.key_id);
    process.env.NEXTGENT_SECRET_KEY_PREVIOUS = oldKey;
    assert.equal(await resolveSecret(a.workspace.id, 'rotating'), 'value-one');
    const result = await rotateSecrets();
    assert.equal(result.rotated, 2);
    delete process.env.NEXTGENT_SECRET_KEY_PREVIOUS;
    assert.equal(await resolveSecret(a.workspace.id, 'rotating'), 'value-one');
    assert.equal(await resolveSecret(b.workspace.id, 'rotating'), 'value-two');
    assert.deepEqual(await rotateSecrets(), { rotated: 0, keyId: result.keyId });
  });

  await t.test('metrics are disabled without a token, authenticated with one, and expose operational gauges', async () => {
    assert.equal((await fetch(base + '/metrics')).status, 404);
    process.env.NEXTGENT_METRICS_TOKEN = 'metrics-test-token';
    assert.equal((await fetch(base + '/metrics')).status, 401);
    assert.equal((await fetch(base + '/metrics', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const response = await fetch(base + '/metrics', { headers: { authorization: 'Bearer metrics-test-token' } });
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const name of ['nextgent_http_requests_total', 'nextgent_tasks', 'nextgent_oldest_due_task_age_seconds', 'nextgent_devices']) {
      assert.ok(text.includes(name), name);
    }
    const ready = await (await fetch(base + '/ready')).json();
    assert.equal(ready.ok, true);
    assert.ok(ready.migrations >= 9);
  });
});
