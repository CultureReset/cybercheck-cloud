import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { connect, close, one, q } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { workTasks } from '../src/task-worker.js';
import { publish } from '../src/catalog.js';
import { install, setEnabled } from '../src/installs.js';
import { setQuota } from '../src/usage.js';
import { upsertPlan, assignPlan } from '../src/billing.js';
import { fold } from '../src/calendar-feed.js';
import * as appdata from '../src/appdata.js';

test('business services: approved messages, suppression, plans and entitlements, calendar feeds', { timeout: 60000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const uid = randomUUID();
  const owner = await register({ name: 'B', email: 'b-' + uid + '@example.test', password: 'business-password-1', organizationName: 'B ' + uid });
  const rival = await register({ name: 'R', email: 'br-' + uid + '@example.test', password: 'business-password-2', organizationName: 'BR ' + uid });
  const tokens = { owner: (await createSession(owner.user.id)).token, rival: (await createSession(rival.user.id)).token };
  const base = await listen(createServer());

  // A stand-in relay speaking the platform's channel contract.
  const sent = []; let mode = 'ok';
  const relay = express(); relay.use(express.json());
  relay.post('/send', (req, res) => {
    sent.push({ auth: req.get('authorization'), key: req.get('idempotency-key'), body: req.body });
    if (mode === 'ok') return res.json({ id: 'prov-' + sent.length });
    if (mode === 'reject') return res.status(400).json({ error: 'bad number' });
    if (mode === 'error') return res.status(502).end();
    if (mode === 'drop') return setTimeout(() => res.destroy(), 20);
    if (mode === 'noid') return res.json({});
  });
  const relayBase = await listen(relay);
  process.env.RELAY_TEST_KEY = 'relay-test-credential';
  process.env.NEXTGENT_CHANNELS = JSON.stringify([
    { id: 'sms1', workspaceId: owner.workspace.id, type: 'sms', baseUrl: relayBase, apiKeyEnv: 'RELAY_TEST_KEY', from: '+15550001111' },
    { id: 'mail1', workspaceId: owner.workspace.id, type: 'email', baseUrl: relayBase, apiKeyEnv: 'RELAY_TEST_KEY', from: 'noreply@example.test' },
  ]);
  t.after(async () => {
    await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); }))); await close();
    for (const k of ['RELAY_TEST_KEY', 'NEXTGENT_CHANNELS', 'NEXTGENT_ENFORCE_ENTITLEMENTS', 'NEXTGENT_BILLING_WEBHOOK_SECRET']) delete process.env[k];
  });
  const call = async (path, { method = 'GET', body, token = tokens.owner, headers = {}, raw } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json', ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await response.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: response.status, body: json, text, headers: response.headers };
  };
  const ws = '/v1/workspaces/' + owner.workspace.id;
  const sendMessage = async (input, approve = true) => {
    const response = await call(ws + '/tasks', { method: 'POST', body: { kind: 'message', idempotencyKey: randomUUID(), input } });
    if (response.status !== 202 || !approve) return { response };
    const id = response.body.task.id;
    const detail = (await call(ws + '/tasks/' + id)).body;
    assert.equal(detail.task.state, 'awaiting_approval');
    await call(ws + '/tasks/' + id + '/approve', { method: 'POST', body: { inputHash: detail.task.inputHash } });
    await workTasks();
    return { response, id, row: await one('select state,error_code,result from platform.tasks where id=$1', [id]) };
  };

  await t.test('a message waits for approval of its exact content, then goes out once through the relay', async () => {
    assert.deepEqual((await call(ws + '/channels')).body.channels.map(c => c.id).sort(), ['mail1', 'sms1']);
    const pending = await sendMessage({ channelId: 'sms1', to: '+15551234567', body: 'Your appointment is tomorrow.' }, false);
    assert.equal(pending.response.status, 202);
    assert.equal(sent.length, 0, 'nothing is sent before approval');
    const sentOne = await sendMessage({ channelId: 'sms1', to: '+15551234567', body: 'Your appointment is tomorrow.' });
    assert.equal(sentOne.row.state, 'completed');
    assert.equal(sentOne.row.result.providerMessageId, 'prov-1');
    assert.equal(sent[0].auth, 'Bearer relay-test-credential');
    assert.equal(sent[0].key, sentOne.id, 'the task id is the relay idempotency key');
    assert.deepEqual(sent[0].body, { type: 'sms', from: '+15550001111', to: '+15551234567', body: 'Your appointment is tomorrow.' });
    assert.equal((await one("select quantity from platform.usage_events where workspace_id=$1 and meter='sms.messages'", [owner.workspace.id])).quantity, '1');
    const tampered = await call(ws + '/tasks/' + pending.response.body.task.id + '/approve', { method: 'POST', body: { inputHash: 'f'.repeat(64) } });
    assert.ok(tampered.status >= 400, 'approval is bound to the exact content');
  });

  await t.test('input is validated per channel type and channels are workspace-bound', async () => {
    assert.equal((await sendMessage({ channelId: 'sms1', to: '555-1234', body: 'x' }, false)).response.status, 400);
    assert.equal((await sendMessage({ channelId: 'mail1', to: 'a@example.test', body: 'x' }, false)).response.status, 400, 'email needs a subject');
    assert.equal((await sendMessage({ channelId: 'mail1', to: 'a@example.test\r\nbcc:b@example.test', subject: 's', body: 'x' }, false)).response.status, 400, 'header injection');
    assert.equal((await sendMessage({ channelId: 'nope', to: '+15551234567', body: 'x' }, false)).response.status, 404);
    const rivalCall = await call('/v1/workspaces/' + rival.workspace.id + '/tasks', { method: 'POST', token: tokens.rival, body: { kind: 'message', idempotencyKey: randomUUID(), input: { channelId: 'sms1', to: '+15551234567', body: 'x' } } });
    assert.equal(rivalCall.status, 404, "another workspace cannot use this workspace's channel");
    assert.equal((await call(ws + '/channels', { token: tokens.rival })).status, 404);
    const mail = await sendMessage({ channelId: 'mail1', to: 'Pat@Example.test', subject: 'Receipt', body: 'Thanks.' });
    assert.equal(mail.row.state, 'completed');
  });

  await t.test('suppressed recipients are never messaged; the list stores hashes only', async () => {
    const before = sent.length;
    assert.equal((await call(ws + '/messaging/suppressions', { method: 'POST', body: { channelType: 'email', address: ' PAT@example.test ', reason: 'opt_out' } })).status, 201);
    const blocked = await sendMessage({ channelId: 'mail1', to: 'pat@example.test', subject: 'More', body: 'Hi' });
    assert.equal(blocked.row.state, 'failed'); assert.equal(blocked.row.error_code, 'recipient_suppressed');
    assert.equal(sent.length, before);
    const listed = await call(ws + '/messaging/suppressions');
    assert.equal(JSON.stringify(listed.body).includes('pat@example.test'), false);
    assert.equal(listed.body.suppressions[0].address_prefix.length, 12);
    assert.equal((await call(ws + '/messaging/suppressions/remove', { method: 'POST', body: { channelType: 'email', address: 'pat@example.test' } })).status, 200);
    assert.equal((await sendMessage({ channelId: 'mail1', to: 'pat@example.test', subject: 'More', body: 'Hi' })).row.state, 'completed');
  });

  await t.test('an ambiguous outcome is uncertain and never resent; a definite rejection is failed', async () => {
    mode = 'error';
    let before = sent.length;
    const unknown = await sendMessage({ channelId: 'sms1', to: '+15557654321', body: 'Maybe' });
    assert.equal(unknown.row.state, 'uncertain');
    await workTasks(); await workTasks();
    assert.equal(sent.length, before + 1, 'not retried');
    mode = 'drop'; before = sent.length;
    const dropped = await sendMessage({ channelId: 'sms1', to: '+15557654322', body: 'Dropped' });
    assert.equal(dropped.row.state, 'uncertain');
    mode = 'noid';
    assert.equal((await sendMessage({ channelId: 'sms1', to: '+15557654323', body: 'No id' })).row.state, 'uncertain');
    mode = 'reject';
    const rejected = await sendMessage({ channelId: 'sms1', to: '+15557654324', body: 'Bad' });
    assert.equal(rejected.row.state, 'failed'); assert.equal(rejected.row.error_code, 'channel_rejected');
    mode = 'ok';
    // The operator confirms from the relay's own records that the first one did go out.
    const reconciled = await call(ws + '/tasks/' + unknown.id + '/reconcile', { method: 'POST', body: { externalId: 'prov-from-relay-log' } });
    assert.equal(reconciled.status, 200);
    assert.equal((await one('select state, external_id from platform.tasks where id=$1', [unknown.id])).state, 'completed');
    const none = await call(ws + '/tasks/' + dropped.id + '/reconcile', { method: 'POST', body: { confirmedNoRemoteJob: true } });
    assert.equal(none.status, 200);
    assert.equal((await one('select state from platform.tasks where id=$1', [dropped.id])).state, 'cancelled');
  });

  await t.test('quota exhaustion stops sending', async () => {
    const used = Number((await one("select coalesce(sum(quantity),0) as n from platform.usage_events where workspace_id=$1 and meter='sms.messages'", [owner.workspace.id])).n);
    await setQuota({ workspaceId: owner.workspace.id, meter: 'sms.messages', period: 'day', limit: used + 1 });
    assert.equal((await sendMessage({ channelId: 'sms1', to: '+15558880001', body: 'last one' })).row.state, 'completed');
    const over = await sendMessage({ channelId: 'sms1', to: '+15558880002', body: 'over' });
    assert.equal(over.row.state, 'failed'); assert.equal(over.row.error_code, 'quota_exceeded');
  });

  await t.test('plans: assignment rewrites quotas, lapsed subscriptions zero them, features gate only when enforcement is on', async () => {
    await upsertPlan({ id: 'pro' + uid.slice(0, 6), name: 'Pro', entitlements: { features: ['apps.paid', 'messaging.sms'], limits: [{ meter: 'model.tokens', period: 'month', limit: 500 }] } });
    const planId = 'pro' + uid.slice(0, 6);
    await assert.rejects(upsertPlan({ id: 'Bad Id', name: 'x', entitlements: {} }), e => e.status === 400);
    await assert.rejects(upsertPlan({ id: 'neg', name: 'x', entitlements: { limits: [{ meter: 'm', period: 'year', limit: 1 }] } }), e => e.status === 400);
    await assert.rejects(assignPlan({ workspaceId: owner.workspace.id, planId: 'missing' }), e => e.status === 400);

    const paid = { schema_version: 1, id: 'biz' + uid.slice(0, 8) + '.paid', name: 'paid', version: '1.0.0', publisher: 'biz' + uid.slice(0, 8),
      runtime: { type: 'service', base_url: 'http://127.0.0.1:49999' }, pricing: { model: 'flat', amount: 5, currency: 'USD', interval: 'month' } };
    await publish({ manifest: paid });
    process.env.NEXTGENT_ENFORCE_ENTITLEMENTS = 'false';
    const free = await install({ workspaceId: rival.workspace.id, userId: rival.user.id, appId: paid.id, grants: [] });
    assert.ok(free.installationId, 'without enforcement a paid app installs as before');
    process.env.NEXTGENT_ENFORCE_ENTITLEMENTS = 'true';
    await assert.rejects(install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: paid.id, grants: [] }), e => e.status === 402);
    assert.equal((await sendMessage({ channelId: 'sms1', to: '+15559990001', body: 'x' })).row.error_code, 'not_entitled');

    await assignPlan({ workspaceId: owner.workspace.id, planId });
    assert.deepEqual((await call(ws + '/entitlements')).body.features, ['apps.paid', 'messaging.sms']);
    assert.ok((await install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: paid.id, grants: [] })).installationId);
    assert.deepEqual((await q('select meter,quota_limit from platform.quotas where workspace_id=$1', [owner.workspace.id])).map(r => [r.meter, r.quota_limit]), [['model.tokens', '500']],
      'the plan replaces earlier quotas');
    await assignPlan({ workspaceId: owner.workspace.id, planId, status: 'past_due' });
    assert.equal((await call(ws + '/entitlements')).body.live, false);
    assert.equal((await one('select quota_limit from platform.quotas where workspace_id=$1', [owner.workspace.id])).quota_limit, '0');
    await assignPlan({ workspaceId: owner.workspace.id, planId, status: 'active', periodEnd: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await call(ws + '/entitlements')).body.live, false, 'an expired period is not live');
    delete process.env.NEXTGENT_ENFORCE_ENTITLEMENTS;
  });

  await t.test('billing webhook: signed, fresh, idempotent', async () => {
    const planId = 'hook' + uid.slice(0, 6);
    await upsertPlan({ id: planId, name: 'Hook', entitlements: { features: ['x.y'], limits: [] } });
    const event = (extra = {}) => JSON.stringify({ eventId: 'evt-' + randomUUID(), type: 'subscription.updated', workspaceId: owner.workspace.id, planId, status: 'active', timestamp: Date.now(), ...extra });
    const sign = (body, secret = 'webhook-test-secret') => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    const post = (body, signature) => call('/v1/billing/webhook', { method: 'POST', token: null, raw: body, headers: signature ? { 'x-nextgent-signature': signature } : {} });
    const first = event();
    assert.equal((await post(first, sign(first))).status, 404, 'without a configured secret the route does not exist');
    process.env.NEXTGENT_BILLING_WEBHOOK_SECRET = 'webhook-test-secret';
    assert.equal((await post(first)).status, 403);
    assert.equal((await post(first, sign(first, 'wrong'))).status, 403);
    assert.equal((await post(first, sign(first).replace(/.$/, c => c === '0' ? '1' : '0'))).status, 403);
    assert.equal((await post(first, sign(first))).body.applied, true);
    assert.equal((await one('select plan_id from platform.subscriptions where workspace_id=$1', [owner.workspace.id])).plan_id, planId);
    assert.equal((await post(first, sign(first))).body.duplicate, true, 'a replay changes nothing');
    const stale = event({ timestamp: Date.now() - 3_600_000 });
    assert.equal((await post(stale, sign(stale))).status, 400);
    const unknown = event({ workspaceId: randomUUID() });
    assert.equal((await post(unknown, sign(unknown))).status, 400);
    const notAPlan = event({ planId: 'does-not-exist' });
    assert.equal((await post(notAPlan, sign(notAPlan))).status, 400);
    const retry = JSON.parse(notAPlan); 
    assert.equal(await one('select 1 from platform.billing_events where event_id=$1', [retry.eventId]), null, 'a failed event is not marked as seen');
  });

  await t.test('calendar feeds: a revocable secret URL serves valid iCalendar from an installed app table', async () => {
    const pub = 'cal' + uid.slice(0, 8);
    const manifest = { schema_version: 1, id: pub + '.events', name: 'events', version: '1.0.0', publisher: pub, runtime: { type: 'service', base_url: 'http://127.0.0.1:49999' },
      data: { namespace: 'cal_' + uid.slice(0, 8), delete_on_uninstall: false, tables: { events: { columns: {
        title: { type: 'text', required: true }, notes: { type: 'text' }, starts_at: { type: 'timestamp', required: true }, ends_at: { type: 'timestamp' }, day: { type: 'date' }, count: { type: 'integer' } } } } } };
    await publish({ manifest });
    const installed = await install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: manifest.id, grants: [] });
    await setEnabled({ workspaceId: owner.workspace.id, userId: owner.user.id, installationId: installed.installationId, enabled: true });
    const ctx = { namespace: manifest.data.namespace, table: 'events', workspaceId: owner.workspace.id, installationId: installed.installationId };
    const long = 'Quarterly review, with finance; ' + 'é'.repeat(80);
    await appdata.insert({ ...ctx, values: { title: long, notes: 'Line one\nLine two', starts_at: '2027-01-15T15:00:00Z', ends_at: '2027-01-15T16:30:00Z', count: 1 } });
    await appdata.insert({ ...ctx, values: { title: 'No start yet', starts_at: '2027-02-01T00:00:00Z' } });
    await appdata.insert({ ...ctx, values: { title: 'Elsewhere', starts_at: '2027-03-01T00:00:00Z' }, ...{} });

    const feedBody = { label: 'Team calendar', namespace: manifest.data.namespace, table: 'events', summary: 'title', start: 'starts_at', end: 'ends_at', description: 'notes' };
    assert.equal((await call(ws + '/calendar-feeds', { method: 'POST', body: { ...feedBody, summary: 'count' } })).status, 400, 'summary must be text');
    assert.equal((await call(ws + '/calendar-feeds', { method: 'POST', body: { ...feedBody, start: 'title' } })).status, 400, 'start must be a timestamp or date');
    assert.equal((await call(ws + '/calendar-feeds', { method: 'POST', body: { ...feedBody, table: 'nope' } })).status, 404);
    assert.equal((await call(ws + '/calendar-feeds', { method: 'POST', body: { ...feedBody, summary: 'title"; drop table x; --' } })).status, 400);
    assert.equal((await call('/v1/workspaces/' + rival.workspace.id + '/calendar-feeds', { method: 'POST', token: tokens.rival, body: feedBody })).status, 404, "another workspace has not installed this app's table");

    const feed = (await call(ws + '/calendar-feeds', { method: 'POST', body: feedBody })).body;
    assert.match(feed.token, /^ngc_/);
    assert.equal((await one('select token_hash from platform.calendar_feeds where id=$1', [feed.id])).token_hash.includes(feed.token), false, 'only a hash is stored');
    const ics = await call(feed.path, { token: null });
    assert.equal(ics.status, 200);
    assert.match(ics.headers.get('content-type'), /^text\/calendar/);
    assert.equal(ics.headers.get('cache-control'), 'private, no-store');
    const text = ics.text;
    assert.ok(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n') && text.endsWith('END:VCALENDAR\r\n'));
    assert.equal((text.match(/BEGIN:VEVENT/g) ?? []).length, 3);
    assert.ok(text.includes('DTSTART:20270115T150000Z') && text.includes('DTEND:20270115T163000Z'));
    assert.ok(text.includes('DESCRIPTION:Line one\\nLine two'));
    assert.ok(text.replace(/\r\n /g, '').includes('SUMMARY:Quarterly review\\, with finance\\; é'), 'text is escaped and unfolded');
    for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, 'every physical line is within 75 octets');
    assert.equal(fold('x'.repeat(200)).split('\r\n').every(l => l.length <= 75), true);

    const other = await register({ name: 'O', email: 'bo-' + uid + '@example.test', password: 'business-password-3', organizationName: 'BO ' + uid });
    const otherSession = (await createSession(other.user.id)).token;
    assert.equal((await call('/v1/workspaces/' + other.workspace.id + '/calendar-feeds/' + feed.id, { method: 'DELETE', token: otherSession })).status, 404, 'a feed can only be revoked inside its workspace');
    assert.equal((await call(feed.path, { token: null })).status, 200);
    assert.equal((await call('/v1/calendar/ngc_' + 'a'.repeat(43) + '.ics', { token: null })).status, 404);
    assert.equal((await call(ws + '/calendar-feeds/' + feed.id, { method: 'DELETE' })).status, 200);
    assert.equal((await call(feed.path, { token: null })).status, 404, 'a revoked feed stops serving');
    assert.equal((await call(ws + '/calendar-feeds')).body.feeds[0].revoked_at !== null, true);
  });
});
