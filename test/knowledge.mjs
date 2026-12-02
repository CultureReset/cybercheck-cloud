import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connect, close, q } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { normalizeRetrieval } from '../src/knowledge.js';
import { setQuota } from '../src/usage.js';

test('knowledge and memory: consent-gated retrieval, one contract, tenant and personal scope', { timeout: 30000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const uid = randomUUID();
  const owner = await register({ name: 'K', email: 'k-' + uid + '@example.test', password: 'knowledge-password-1', organizationName: 'K ' + uid });
  const rival = await register({ name: 'R', email: 'r-' + uid + '@example.test', password: 'knowledge-password-2', organizationName: 'R ' + uid });
  const member = await register({ name: 'M', email: 'm-' + uid + '@example.test', password: 'knowledge-password-3', organizationName: 'M ' + uid });
  const viewer = await register({ name: 'V', email: 'v-' + uid + '@example.test', password: 'knowledge-password-4', organizationName: 'V ' + uid });
  const orgOf = async workspaceId => (await q('select organization_id from platform.workspaces where id=$1', [workspaceId]))[0].organization_id;
  const org = await orgOf(owner.workspace.id);
  for (const [who, role] of [[member, 'member'], [viewer, 'viewer']]) {
    await q('insert into platform.org_members(organization_id,user_id,role) values ($1,$2,$3)', [org, who.user.id, role]);
  }
  const tokens = {
    owner: (await createSession(owner.user.id)).token, rival: (await createSession(rival.user.id)).token,
    member: (await createSession(member.user.id)).token, viewer: (await createSession(viewer.user.id)).token,
  };

  // An MCP search tool shaped like a typical index: read-only annotation, JSON text payload.
  const calls = [];
  let payload = { results: [
    { document_id: 'doc-1', semantic_identifier: 'Refund policy', blurb: 'Refunds within 30 days.', link: 'https://docs.example.test/refunds', score: 0.91 },
    { document_id: 'doc-2', semantic_identifier: 'Shipping', content: 'Ships in 2 days.', link: 'javascript:alert(1)' },
    { junk: true },
  ] };
  const remote = express(); remote.use(express.json());
  remote.all('/mcp', async (req, res) => {
    const server = new Server({ name: 'index-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'search_documents', description: 'Search', inputSchema: { type: 'object', properties: { q: { type: 'string' }, top_k: { type: 'number' } } }, annotations: { readOnlyHint: true } }] }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => { calls.push(params.arguments); return { content: [{ type: 'text', text: JSON.stringify(payload) }] }; });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void server.close());
    await server.connect(transport); await transport.handleRequest(req, res, req.body);
  });
  const remoteUrl = await listen(remote);
  process.env.KNOWLEDGE_FIXTURE_KEY = 'fixture';
  process.env.NEXTGENT_CONNECTORS = JSON.stringify([{ id: 'index', workspaceId: owner.workspace.id, url: remoteUrl + '/mcp', apiKeyEnv: 'KNOWLEDGE_FIXTURE_KEY',
    readTools: [{ name: 'search_documents', capability: 'knowledge.search', queryArg: 'q', limitArg: 'top_k' }] }]);
  const base = await listen(createServer());
  t.after(async () => { await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); }))); await close(); delete process.env.NEXTGENT_CONNECTORS; delete process.env.KNOWLEDGE_FIXTURE_KEY; });
  const call = async (path, { method = 'GET', body, as = 'owner', workspace = owner.workspace.id } = {}) => {
    const response = await fetch(`${base}/v1/workspaces/${workspace}${path}`, { method, headers: { authorization: 'Bearer ' + tokens[as], 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };

  await t.test('the retrieval contract maps common shapes, drops junk and unsafe links, and bounds size', () => {
    const out = normalizeRetrieval(payload, 'connector:index');
    assert.deepEqual(out.results.map(r => [r.id, r.title, r.url, r.score]), [['doc-1', 'Refund policy', 'https://docs.example.test/refunds', 0.91], ['doc-2', 'Shipping', null, null]]);
    assert.equal(out.results[0].origin, 'connector:index');
    assert.equal(normalizeRetrieval({ nothing: 1 }, 'x').malformed, true);
    assert.equal(normalizeRetrieval([{ title: 't', snippet: 'x'.repeat(5000) }], 'x').results[0].snippet.length, 2000);
    assert.equal(normalizeRetrieval(Array.from({ length: 50 }, (_, i) => ({ title: 't' + i })), 'x').results.length, 20);
  });

  await t.test('a connector is unusable until a member records consent for an account, and revoking consent stops it', async () => {
    const search = body => call('/knowledge/search', { method: 'POST', body: { connectorId: 'index', query: 'refund', ...body } });
    const before = (await search()).body;
    assert.equal(before.sources['connector:index'].ok, false); assert.equal(before.sources['connector:index'].code, 'forbidden');
    assert.equal(calls.length, 0, 'the index was not called without consent');
    assert.equal((await call('/knowledge/sources', { method: 'POST', body: { connectorId: 'index', accountRef: 'x' }, as: 'member' })).status, 403, 'consent is an admin act');
    assert.equal((await call('/knowledge/sources', { method: 'POST', body: { connectorId: 'nope', accountRef: 'x' } })).status, 404);
    const consent = await call('/knowledge/sources', { method: 'POST', body: { connectorId: 'index', accountRef: 'drive:owner@example.test', description: 'Shared drive' } });
    assert.equal(consent.status, 201);
    const again = await call('/knowledge/sources', { method: 'POST', body: { connectorId: 'index', accountRef: 'drive:owner@example.test' } });
    assert.equal(again.body.source.id, consent.body.source.id, 'one live consent per account');
    const ok = (await search({ limit: 1 })).body;
    assert.equal(ok.sources['connector:index'].ok, true);
    assert.deepEqual(ok.results.map(r => r.title), ['Refund policy']);
    assert.deepEqual(calls.at(-1), { q: 'refund', top_k: 1 }, 'configured argument names are used');
    assert.equal((await call('/knowledge/search', { method: 'POST', body: { connectorId: 'index', query: 'x' }, as: 'rival', workspace: rival.workspace.id })).body.sources['connector:index'].code, 'not_found');
    assert.equal((await call('/knowledge/sources/' + consent.body.source.id, { method: 'DELETE' })).status, 200);
    const after = calls.length;
    assert.equal((await search()).body.sources['connector:index'].ok, false);
    assert.equal(calls.length, after);
    const audit = (await call('/audit')).body.entries.map(e => e.action);
    for (const action of ['knowledge.consent_recorded', 'knowledge.consent_revoked', 'knowledge.searched']) assert.ok(audit.includes(action), action);
    assert.ok(!JSON.stringify((await call('/audit')).body).includes('refund'), 'queries are not written to the audit log');
  });

  await t.test('knowledge queries are metered and quota-limited', async () => {
    await call('/knowledge/sources', { method: 'POST', body: { connectorId: 'index', accountRef: 'drive:owner@example.test' } });
    const used = (await q("select coalesce(sum(quantity),0)::int as n from platform.usage_events where workspace_id=$1 and meter='knowledge.queries'", [owner.workspace.id]))[0].n;
    assert.equal(used, 1, 'only the one successful connector search was metered');
    await setQuota({ workspaceId: owner.workspace.id, meter: 'knowledge.queries', period: 'day', limit: used });
    const limited = (await call('/knowledge/search', { method: 'POST', body: { connectorId: 'index', query: 'refund' } })).body;
    assert.equal(limited.sources['connector:index'].code, 'quota_exceeded');
    await q('delete from platform.quotas where workspace_id=$1', [owner.workspace.id]);
  });

  await t.test('memories: full-text recall, workspace vs personal scope, tag filter, viewer read-only, forgetting rules', async () => {
    const add = (body, as = 'owner') => call('/memories', { method: 'POST', body, as });
    const shared = (await add({ title: 'Parking', content: 'Staff park behind the north building.', tags: ['ops'] })).body.memory;
    const mine = (await add({ title: 'Private note', content: 'My parking pass number is 4411.', scope: 'user' }, 'member')).body.memory;
    assert.equal((await add({ title: 'No', content: 'viewer write' }, 'viewer')).status, 403);
    for (const bad of [{ title: '', content: 'x' }, { title: 't', content: 'x', scope: 'galaxy' }, { title: 't', content: 'x', tags: ['Bad Tag'] }, { title: 't', content: 'x'.repeat(8001) }]) {
      assert.equal((await add(bad)).status, 400);
    }
    const recall = (query, as, extra = {}) => call('/knowledge/search', { method: 'POST', body: { query, ...extra }, as });
    assert.deepEqual((await recall('parking', 'owner')).body.results.map(r => r.title), ['Parking']);
    assert.deepEqual((await recall('parking', 'member')).body.results.map(r => r.title).sort(), ['Parking', 'Private note']);
    assert.deepEqual((await recall('parking', 'viewer')).body.results.map(r => r.title), ['Parking'], 'a viewer sees shared memories only');
    assert.deepEqual((await recall('parking', 'rival', { })).status, 404);
    assert.deepEqual((await call('/knowledge/search', { method: 'POST', body: { query: 'parking' }, as: 'rival', workspace: rival.workspace.id })).body.results, []);
    assert.equal((await recall('north building', 'owner')).body.results[0].origin, 'memory');
    assert.equal((await recall('', 'owner')).status, 400);
    assert.equal((await recall('x'.repeat(501), 'owner')).status, 400);
    assert.equal((await recall('parking', 'owner', { limit: 99 })).status, 400);
    const exported = (await call('/export')).body;
    assert.deepEqual(exported.memories.map(m => m.title), ['Parking'], 'the export carries shared memories, never personal ones');
    assert.ok(exported.knowledgeSources.length >= 1);
    assert.equal((await call('/memories/' + mine.id, { method: 'DELETE', as: 'owner' })).status, 404, 'an admin cannot read or erase a personal memory');
    assert.equal((await call('/memories/' + mine.id, { method: 'DELETE', as: 'member' })).status, 200);
    assert.equal((await call('/memories/' + shared.id, { method: 'DELETE', as: 'member' })).status, 404, 'a member cannot delete a shared memory they do not own');
    assert.equal((await call('/memories/' + shared.id, { method: 'DELETE', as: 'owner' })).status, 200);
    assert.deepEqual((await recall('parking', 'owner')).body.results, []);
  });
});
