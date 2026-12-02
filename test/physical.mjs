import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { connect, close, one, q } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { workTasks } from '../src/task-worker.js';
import { receiptStatement } from '../src/physical.js';

test('physical execution: approved actions reach paired executors and complete only on signed receipts', { timeout: 40000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const uid = randomUUID();
  const owner = await register({ name: 'P', email: 'p-' + uid + '@example.test', password: 'physical-password-1', organizationName: 'P ' + uid });
  const session = await createSession(owner.user.id);
  const base = await listen(createServer());
  t.after(async () => { await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); }))); await close(); delete process.env.NEXTGENT_APPROVAL_GATEWAY_URL; delete process.env.NEXTGENT_APPROVAL_GATEWAY_KEY; });
  const call = async (path, { method = 'GET', body, token = session.token } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const ws = '/v1/workspaces/' + owner.workspace.id;
  const pairExecutor = async (label, capabilities, keys = generateKeyPairSync('ed25519')) => {
    const code = (await call(ws + '/pairing-codes', { method: 'POST', body: { label, kind: 'executor', capabilities } })).body;
    const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const paired = await call('/v1/pair', { method: 'POST', body: { code: code.code, publicKey }, token: null });
    return { ...paired.body, keys, status: paired.status };
  };
  const submit = async (device, action = 'android.open_app', params = { package: 'com.example.app' }) => {
    const key = randomUUID();
    const response = await call(ws + '/tasks', { method: 'POST', body: { kind: 'physical_action', idempotencyKey: key, input: { deviceId: device.device.id, action, params, title: 'Open the app' } } });
    return { response, id: response.body.task?.id };
  };
  const approve = async id => {
    const detail = (await call(ws + '/tasks/' + id)).body;
    return call(ws + '/tasks/' + id + '/approve', { method: 'POST', body: { inputHash: detail.task.inputHash } });
  };
  const work = async id => { await q("update platform.tasks set run_at = now() where id=$1 and state='waiting_external'", [id]); await workTasks(); return one('select state, error_code, result from platform.tasks where id=$1', [id]); };
  const receipt = (action, device, { outcome = 'succeeded', bytes = Buffer.from('screenshot-bytes'), keys = device.keys, tamper = {} } = {}) => {
    const evidenceSha256 = createHash('sha256').update(bytes).digest('hex');
    const observedAt = new Date().toISOString();
    const statement = receiptStatement({ actionId: action.id, inputHash: action.inputHash, nonce: action.nonce, outcome, evidenceSha256, observedAt, ...tamper });
    return { outcome, observedAt, evidence: { kind: 'screenshot', sha256: evidenceSha256, summary: 'App is in the foreground', base64: bytes.toString('base64') },
      signature: sign(null, statement, keys.privateKey).toString('base64') };
  };
  const lease = async device => (await call('/v1/executor/next', { token: device.token })).body.action;

  const phone = await pairExecutor('Android phone', ['android.open_app']);
  await t.test('executors are paired with a key; capabilities bound which actions can be requested', async () => {
    assert.equal(phone.status, 201); assert.equal(phone.device.kind, 'executor');
    assert.equal((await one('select public_key from platform.devices where id=$1', [phone.device.id])).public_key.includes('PUBLIC KEY'), true);
    const noKey = (await call(ws + '/pairing-codes', { method: 'POST', body: { label: 'x', kind: 'executor', capabilities: ['a.b'] } })).body;
    assert.equal((await call('/v1/pair', { method: 'POST', body: { code: noKey.code }, token: null })).status, 400, 'an executor must present a key');
    assert.equal((await call('/v1/pair', { method: 'POST', body: { code: noKey.code, publicKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) }, token: null })).status, 400, 'a non-Ed25519 key is refused');
    const retried = await call('/v1/pair', { method: 'POST', body: { code: noKey.code, publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) }, token: null });
    assert.equal(retried.status, 201, 'a refused key does not burn the one-time code');
    assert.equal((await submit(phone, 'android.delete_everything')).response.status, 403);
    assert.equal((await submit({ device: { id: randomUUID() } })).response.status, 404);
    assert.equal((await call('/v1/executor/next', { token: session.token })).status, 401);
  });

  await t.test('nothing is dispatched before approval; the receipt completes the task with verified evidence', async () => {
    const { response, id } = await submit(phone);
    assert.equal(response.status, 202); assert.equal(response.body.task.state, 'awaiting_approval');
    await workTasks();
    assert.equal(await one('select 1 from platform.physical_actions where task_id=$1', [id]), null);
    assert.equal((await call('/v1/executor/next', { token: phone.token })).body.action, null);
    assert.equal((await call(ws + '/tasks/' + id + '/approve', { method: 'POST', body: { inputHash: 'wrong' } })).status, 409);
    assert.equal((await approve(id)).status, 200);
    await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1', [id])).state, 'waiting_external');
    const action = await lease(phone);
    assert.equal(action.action, 'android.open_app'); assert.deepEqual(action.params, { package: 'com.example.app' });
    assert.equal(await lease(phone), null, 'a leased action is not handed out twice');
    assert.equal((await work(id)).state, 'waiting_external', 'a lease alone is not completion');

    const post = body => call('/v1/executor/actions/' + action.id + '/receipt', { method: 'POST', token: phone.token, body });
    const stranger = generateKeyPairSync('ed25519');
    assert.equal((await post(receipt(action, phone, { keys: stranger }))).status, 403, 'signed by another key');
    assert.equal((await post(receipt(action, phone, { tamper: { nonce: 'other-nonce' } }))).status, 403, 'wrong nonce');
    assert.equal((await post(receipt(action, phone, { tamper: { inputHash: 'f'.repeat(64) } }))).status, 403, 'wrong approved input');
    assert.equal((await post(receipt(action, phone, { tamper: { actionId: randomUUID() } }))).status, 403, 'replayed from another action');
    const forged = receipt(action, phone); forged.outcome = 'failed';
    assert.equal((await post(forged)).status, 403, 'outcome altered after signing');
    const swapped = receipt(action, phone); swapped.evidence.base64 = Buffer.from('different').toString('base64');
    assert.equal((await post(swapped)).status, 400, 'evidence bytes that do not match the signed hash');
    assert.equal((await post({ outcome: 'succeeded' })).status, 400);
    assert.equal((await work(id)).state, 'waiting_external', 'no forged receipt completed the task');

    const good = await post(receipt(action, phone));
    assert.equal(good.status, 201); assert.equal(good.body.verified, true); assert.equal(good.body.late, false);
    assert.equal((await post(receipt(action, phone))).status, 409, 'one receipt per action');
    const done = await work(id);
    assert.equal(done.state, 'completed'); assert.equal(done.result.verified, true);
    assert.equal(done.result.evidence.sha256, createHash('sha256').update('screenshot-bytes').digest('hex'));
    const file = await one('select sha256, name from platform.files where id=$1', [done.result.evidence.fileId]);
    assert.equal(file.sha256, done.result.evidence.sha256);
    const detail = (await call(ws + '/tasks/' + id)).body;
    assert.equal(detail.physical.state, 'succeeded'); assert.equal(detail.physical.outcome, 'succeeded');
  });

  await t.test('a verified failure receipt fails the task', async () => {
    const { id } = await submit(phone); await approve(id); await workTasks();
    const action = await lease(phone);
    const result = await call('/v1/executor/actions/' + action.id + '/receipt', { method: 'POST', token: phone.token, body: receipt(action, phone, { outcome: 'failed', bytes: Buffer.from('error screen') }) });
    assert.equal(result.status, 201);
    const done = await work(id);
    assert.equal(done.state, 'failed'); assert.equal(done.error_code, 'physical_action_failed');
  });

  await t.test('another executor cannot report on an action it was not given', async () => {
    const other = await pairExecutor('Ghost computer', ['android.open_app']);
    const { id } = await submit(phone); await approve(id); await workTasks();
    const action = await lease(phone);
    const response = await call('/v1/executor/actions/' + action.id + '/receipt', { method: 'POST', token: other.token, body: receipt(action, other) });
    assert.equal(response.status, 404);
  });

  await t.test('deadlines: never picked up is failed (nothing happened); picked up but silent is uncertain; a late valid receipt settles it', async () => {
    const a = await submit(phone); await approve(a.id); await workTasks();
    await q("update platform.physical_actions set expires_at = now() - interval '1 second' where task_id=$1", [a.id]);
    const missed = await work(a.id);
    assert.deepEqual([missed.state, missed.error_code], ['failed', 'executor_did_not_pick_up']);

    const b = await submit(phone); await approve(b.id); await workTasks();
    const action = await lease(phone);
    await q("update platform.physical_actions set expires_at = now() - interval '1 second' where task_id=$1", [b.id]);
    const silent = await work(b.id);
    assert.deepEqual([silent.state, silent.error_code], ['uncertain', 'physical_action_expired']);
    const late = await call('/v1/executor/actions/' + action.id + '/receipt', { method: 'POST', token: phone.token, body: receipt(action, phone) });
    assert.equal(late.status, 201); assert.equal(late.body.late, true);
    const settled = await one('select state, result from platform.tasks where id=$1', [b.id]);
    assert.equal(settled.state, 'completed'); assert.equal(settled.result.late, true); assert.equal(settled.result.verified, true);
  });

  await t.test('revoking an executor before pickup cancels the action and fails the task', async () => {
    const doomed = await pairExecutor('Doomed', ['android.open_app']);
    const { id } = await submit(doomed); await approve(id); await workTasks();
    assert.equal((await call(ws + '/devices/' + doomed.device.id, { method: 'DELETE' })).status, 200);
    assert.equal((await call('/v1/executor/next', { token: doomed.token })).status, 401);
    const done = await work(id);
    assert.deepEqual([done.state, done.error_code], ['failed', 'device_revoked']);
    assert.equal((await one('select state from platform.physical_actions where task_id=$1', [id])).state, 'cancelled');
    assert.equal((await submit(doomed)).response.status, 404, 'a revoked executor cannot be targeted');
  });

  await t.test('an external approval gateway must confirm the exact input hash; failure of any kind is a denial', async () => {
    const gateway = express(); gateway.use(express.json());
    const seen = [];
    let mode = 'approve';
    gateway.post('/check', (req, res) => {
      seen.push({ body: req.body, authorization: req.get('authorization') });
      if (mode === 'approve') return res.json({ approved: true, inputHash: req.body.inputHash });
      if (mode === 'deny') return res.json({ approved: false, inputHash: req.body.inputHash });
      if (mode === 'other-hash') return res.json({ approved: true, inputHash: 'f'.repeat(64) });
      res.sendStatus(500);
    });
    process.env.NEXTGENT_APPROVAL_GATEWAY_URL = await listen(gateway);
    process.env.NEXTGENT_APPROVAL_GATEWAY_KEY = 'gateway-fixture-key';
    const outcomes = {};
    for (const m of ['deny', 'other-hash', 'error', 'approve']) {
      mode = m;
      const { id } = await submit(phone); await approve(id); await workTasks();
      outcomes[m] = (await one('select state, error_code from platform.tasks where id=$1', [id]));
    }
    assert.deepEqual(outcomes.deny, { state: 'failed', error_code: 'gateway_denied' });
    assert.deepEqual(outcomes['other-hash'], { state: 'failed', error_code: 'gateway_denied' });
    assert.deepEqual(outcomes.error, { state: 'failed', error_code: 'gateway_denied' });
    assert.equal(outcomes.approve.state, 'waiting_external');
    assert.equal(seen.at(-1).authorization, 'Bearer gateway-fixture-key');
    assert.equal(seen.at(-1).body.action, 'android.open_app');
    assert.match(seen.at(-1).body.inputHash, /^[a-f0-9]{64}$/);
    process.env.NEXTGENT_APPROVAL_GATEWAY_URL = 'http://169.254.169.254';
    const { id } = await submit(phone); await approve(id); await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1', [id])).state, 'queued', 'a non-loopback http gateway is a configuration error, retried not trusted');
  });
});
