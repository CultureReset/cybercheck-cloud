import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { connect, close } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { versionAtLeast } from '../adapters/runtime-registry.js';

test('workforce: runtime probe reports readiness without creating anything', { timeout: 20000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const companyId = randomUUID(), agentId = randomUUID();
  const state = { agent: { companyId, status: 'idle', adapterType: 'hermes_local' }, version: '0.9.2', writes: 0, auth: [] };
  const remote = express();
  remote.use((req, _res, next) => { state.auth.push(req.get('authorization')); if (req.method !== 'GET') state.writes++; next(); });
  remote.get('/api/health', (_req, res) => res.json({ status: 'ok', version: state.version }));
  remote.get('/health', (_req, res) => res.json({ status: 'ok', version: state.version }));
  remote.get('/api/agents/:id', (req, res) => req.params.id === agentId ? res.json(state.agent) : res.sendStatus(404));
  const remoteUrl = await listen(remote);
  const uid = randomUUID();
  const owner = await register({ name: 'W', email: 'w-' + uid + '@example.test', password: 'workforce-password-1', organizationName: 'W ' + uid });
  const session = await createSession(owner.user.id);
  process.env.WORKFORCE_KEY = 'fixture-runtime-credential';
  const bind = extra => ({ workspaceId: owner.workspace.id, apiKeyEnv: 'WORKFORCE_KEY', baseUrl: remoteUrl, ...extra });
  process.env.NEXTGENT_RUNTIMES = JSON.stringify([
    bind({ id: 'pc', type: 'paperclip', companyId, agentId, minVersion: '0.9.0' }),
    bind({ id: 'pc-new', type: 'paperclip', companyId, agentId, minVersion: '1.0.0' }),
    bind({ id: 'pc-wrong-agent', type: 'paperclip', companyId, agentId: randomUUID() }),
    bind({ id: 'hm', type: 'hermes' }),
    bind({ id: 'hm-down', type: 'hermes', baseUrl: 'http://127.0.0.1:9' }),
  ]);
  const platform = await listen(createServer());
  t.after(async () => {
    await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); })));
    await close();
    delete process.env.NEXTGENT_RUNTIMES; delete process.env.WORKFORCE_KEY;
  });
  const probe = async id => (await fetch(`${platform}/v1/workspaces/${owner.workspace.id}/runtimes/${id}/probe`, { headers: { authorization: 'Bearer ' + session.token } })).json();

  await t.test('version comparison', () => {
    assert.ok(versionAtLeast('1.2.3', '1.2.3')); assert.ok(versionAtLeast('v1.10.0', '1.9.9'));
    assert.ok(!versionAtLeast('0.9.2', '1.0')); assert.ok(versionAtLeast('2', '1.9.9'));
  });
  await t.test('a healthy Paperclip binding is ready and shows agent status', async () => {
    const result = await probe('pc');
    assert.equal(result.ready, true);
    assert.deepEqual(result.checks.map(c => [c.name, c.ok]), [['health', true], ['version', true], ['agent', true]]);
    assert.equal(result.checks[2].adapterType, 'hermes_local');
    assert.ok(state.auth.every(h => h === 'Bearer fixture-runtime-credential'));
    assert.ok(!JSON.stringify(result).includes('fixture-runtime-credential'));
    assert.equal(state.writes, 0, 'probing is read-only');
  });
  await t.test('an old version, a foreign company, a missing agent and a paused agent are each reported', async () => {
    assert.equal((await probe('pc-new')).checks.find(c => c.name === 'version').code, 'version_too_old');
    assert.equal((await probe('pc-wrong-agent')).checks.find(c => c.name === 'agent').upstreamStatus, 404);
    state.agent = { ...state.agent, companyId: randomUUID() };
    assert.equal((await probe('pc')).checks.find(c => c.name === 'agent').code, 'runtime_scope_mismatch');
    state.agent = { companyId, status: 'paused' };
    assert.equal((await probe('pc')).checks.find(c => c.name === 'agent').code, 'agent_paused');
  });
  await t.test('Hermes is probed on /health and an unreachable service is not ready', async () => {
    assert.equal((await probe('hm')).ready, true);
    const down = await probe('hm-down');
    assert.equal(down.ready, false);
    assert.equal(down.checks[0].code, 'runtime_unavailable');
  });
  await t.test('a binding from another workspace is not probeable', async () => {
    const other = await register({ name: 'X', email: 'x-' + uid + '@example.test', password: 'workforce-password-2', organizationName: 'X ' + uid });
    const otherSession = await createSession(other.user.id);
    const response = await fetch(`${platform}/v1/workspaces/${other.workspace.id}/runtimes/pc/probe`, { headers: { authorization: 'Bearer ' + otherSession.token } });
    assert.equal(response.status, 404);
  });
});
