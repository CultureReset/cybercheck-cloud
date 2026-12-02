import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { connect, close, q } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { setQuota, usageSummary } from '../src/usage.js';

// An OpenAI-compatible fixture, the wire format llama.cpp's server and cloud
// providers share. It records what it was sent and can fail or stall on demand.
function fixture() {
  const seen = [];
  const app = express(); app.use(express.json());
  app.post('/v1/chat/completions', async (req, res) => {
    seen.push({ body: req.body, authorization: req.get('authorization') ?? null });
    const mode = req.body.messages[0].content;
    if (mode === 'upstream-error') return res.sendStatus(500);
    if (!req.body.stream) {
      return res.json({ choices: [{ message: { content: 'hello world' } }], ...(mode === 'no-usage' ? {} : { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) });
    }
    res.set('content-type', 'text/event-stream');
    const write = o => res.write(`data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`);
    write({ choices: [{ delta: { role: 'assistant' } }] });
    write({ id: 'raw-provider-id', choices: [{ delta: { content: 'hel' } }] });
    // A chunk split across two TCP writes must still parse.
    const chunk = `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\n`;
    res.write(chunk.slice(0, 10)); await new Promise(r => setTimeout(r, 20)); res.write(chunk.slice(10));
    if (mode === 'cut-off') { await new Promise(r => setTimeout(r, 30)); return res.destroy(); }
    write({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    write('[DONE]'); res.end();
  });
  return { app, seen };
}

test('intelligence: inference, streaming and usage controls against an OpenAI-compatible endpoint', { timeout: 30000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const { app: modelApp, seen } = fixture();
  const modelUrl = await listen(modelApp);
  const uid = randomUUID();
  const owner = await register({ name: 'I', email: 'i-' + uid + '@example.test', password: 'intelligence-password', organizationName: 'I ' + uid });
  const other = await register({ name: 'O', email: 'o-' + uid + '@example.test', password: 'intelligence-password', organizationName: 'O ' + uid });
  const session = await createSession(owner.user.id);
  process.env.MODEL_FIXTURE_KEY = 'fixture-credential';
  process.env.NEXTGENT_MODELS = JSON.stringify([
    { id: 'local-llama', model: 'llama-test', profile: 'local', baseUrl: modelUrl + '/v1', workspaceIds: [owner.workspace.id, other.workspace.id] },
    { id: 'cloud-test', model: 'cloud-model', profile: 'cloud', baseUrl: modelUrl.replace('http:', 'https:') + '/v1', apiKeyEnv: 'MODEL_FIXTURE_KEY', workspaceIds: [owner.workspace.id] },
  ]);
  const platform = await listen(createServer());
  t.after(async () => {
    await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); })));
    await close();
    delete process.env.NEXTGENT_MODELS; delete process.env.MODEL_FIXTURE_KEY;
  });
  const post = (path, body, token = session.token) => fetch(platform + '/v1/workspaces/' + owner.workspace.id + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const events = async response => (await response.text()).split('\n\n').filter(Boolean).map(e => JSON.parse(e.replace(/^data: /, '')));

  await t.test('non-streaming completion returns the provider token count and records it', async () => {
    const response = await post('/models/local-llama/complete', { prompt: 'hi', maxTokens: 64 });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, { model: 'local-llama', text: 'hello world', usage: { tokens: 5, source: 'provider' } });
    assert.equal(seen.at(-1).body.max_tokens, 64);
    assert.equal(seen.at(-1).body.model, 'llama-test');
    assert.equal(seen.at(-1).authorization, null, 'a keyless local endpoint receives no credential');
    const summary = await usageSummary(owner.workspace.id);
    assert.deepEqual(summary.meters.map(m => [m.meter, m.day]), [['model.requests', 1], ['model.tokens', 5]]);
  });

  await t.test('a missing provider usage block is estimated and labelled as an estimate', async () => {
    const body = await (await post('/models/local-llama/complete', { prompt: 'no-usage' })).json();
    assert.equal(body.usage.source, 'estimate');
    assert.equal(body.usage.tokens, Math.ceil('no-usage'.length / 4) + Math.ceil('hello world'.length / 4));
  });

  await t.test('maxTokens is bounded and unknown or unauthorised models are refused', async () => {
    assert.equal((await post('/models/local-llama/complete', { prompt: 'hi', maxTokens: 100000 })).status, 400);
    assert.equal((await post('/models/local-llama/complete', { prompt: 'hi', maxTokens: 'many' })).status, 400);
    assert.equal((await post('/models/nope/stream', { prompt: 'hi' })).status, 404);
    assert.equal((await post('/models/cloud-test/stream', { prompt: 'hi' }, session.token)).status, 502, 'cloud endpoint is unreachable over https here');
  });

  await t.test('streaming emits only content deltas, then one done event with usage', async () => {
    const response = await post('/models/local-llama/stream', { prompt: 'stream please' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const list = await events(response);
    assert.deepEqual(list, [{ delta: 'hel' }, { delta: 'lo' }, { done: true, usage: { tokens: 6, source: 'provider' } }]);
    assert.ok(!JSON.stringify(list).includes('raw-provider-id'));
    assert.equal(seen.at(-1).body.stream, true);
    assert.equal(seen.at(-1).body.stream_options.include_usage, true);
    const rows = await q("select detail from platform.usage_events where workspace_id=$1 and meter='model.tokens' order by id desc limit 1", [owner.workspace.id]);
    assert.equal(rows[0].detail.streamed, true);
    assert.equal(rows[0].detail.completed, true);
  });

  await t.test('a stream cut off by the provider ends with a partial error event and is still accounted', async () => {
    const list = await events(await post('/models/local-llama/stream', { prompt: 'cut-off' }));
    assert.deepEqual(list.slice(0, 2), [{ delta: 'hel' }, { delta: 'lo' }]);
    assert.equal(list.at(-1).error, 'model_unavailable');
    assert.equal(list.at(-1).partial, true);
    assert.equal(list.at(-1).usage.source, 'estimate');
  });

  await t.test('an upstream failure is a 502 and is not billed', async () => {
    const before = (await usageSummary(owner.workspace.id)).meters.find(m => m.meter === 'model.requests').day;
    assert.equal((await post('/models/local-llama/complete', { prompt: 'upstream-error' })).status, 502);
    assert.equal((await post('/models/local-llama/stream', { prompt: 'upstream-error' })).status, 502);
    assert.equal((await usageSummary(owner.workspace.id)).meters.find(m => m.meter === 'model.requests').day, before);
  });

  await t.test('request and token quotas stop calls before the provider is contacted, per workspace', async () => {
    const used = (await usageSummary(owner.workspace.id)).meters.find(m => m.meter === 'model.requests').day;
    await setQuota({ workspaceId: owner.workspace.id, meter: 'model.requests', period: 'day', limit: used });
    const calls = seen.length;
    const refused = await post('/models/local-llama/complete', { prompt: 'hi' });
    assert.equal(refused.status, 429);
    assert.equal((await refused.json()).error.code, 'quota_exceeded');
    assert.equal((await post('/models/local-llama/stream', { prompt: 'hi' })).status, 429);
    assert.equal(seen.length, calls, 'the provider was not called');
    // Another workspace using the same model is unaffected.
    const otherSession = await createSession(other.user.id);
    const ok = await fetch(platform + '/v1/workspaces/' + other.workspace.id + '/models/local-llama/complete', {
      method: 'POST', headers: { authorization: 'Bearer ' + otherSession.token, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(ok.status, 200);
    await q("delete from platform.quotas where workspace_id=$1", [owner.workspace.id]);
    await setQuota({ workspaceId: owner.workspace.id, meter: 'model.tokens', period: 'month', limit: 1 });
    assert.equal((await post('/models/local-llama/complete', { prompt: 'hi' })).status, 429);
  });
});
