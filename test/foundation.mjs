import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from '../src/http/server.js';
import { close, connect, one } from '../src/db.js';
import { ensureStore } from '../src/catalog.js';
import { signingKey } from '../src/tokens.js';
import { startReferences } from '../reference-apps/serve.mjs';
import { contentHash } from '../src/manifest.js';

function stop(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

test('the foundation provisions, isolates, upgrades and recovers extensions', { timeout: 20000 }, async t => {
  const uid = randomUUID().slice(0, 8);
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(stop));
    await close();
  });

  let platform;
  const listenPlatform = async (port = 0) => {
    const server = createServer().listen(port, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    platform = `http://127.0.0.1:${server.address().port}`;
    process.env.PLATFORM_URL = platform;
    return server;
  };
  await connect({ url: process.env.DATABASE_URL });
  await signingKey();
  await ensureStore({ slug: 'official', name: 'Official Store' });
  let server = await listenPlatform();
  const references = await startReferences({ ports: { notes: 0, calendar: 0, crm: 0 } });
  servers.push(...references.servers);
  const manifests = Object.fromEntries(references.manifests.map(manifest => {
    const name = manifest.id.split('.')[1];
    return [name, { ...manifest, id: `nextgent.${name}-${uid}`, data: {
      ...manifest.data, namespace: `${manifest.data.namespace}_${uid}`,
    } }];
  }));

  async function request(path, { method = 'GET', token, body, origin, status = 200 } = {}) {
    const response = await fetch(platform + path, {
      method, redirect: 'error',
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(origin && { origin }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path} ${JSON.stringify(result)}`);
    return result;
  }

  async function register(name) {
    const result = await request('/v1/auth/register', {
      method: 'POST', status: 201,
      body: { name, email: `${name.toLowerCase()}-${uid}@example.test`, password: 'foundation-test-password', organizationName: `${name} ${uid}` },
    });
    return { token: result.session.token, workspace: result.workspace.id, user: result.user, path: `/v1/workspaces/${result.workspace.id}` };
  }

  const owner = await register('Owner');
  const other = await register('Other');
  const publish = (manifest, status = 201) => request('/v1/catalog/publish', { method: 'POST', token: owner.token, status, body: { manifest } });
  async function install(actor, manifest, status = 201) {
    const result = await request(actor.path + '/installations', {
      method: 'POST', token: actor.token, status,
      body: { appId: manifest.id, grants: manifest.permissions.map(permission => permission.id) },
    });
    return result.installationId;
  }
  const enable = (actor, id, enabled = true) => request(actor.path + `/installations/${id}/enabled`, {
    method: 'POST', token: actor.token, body: { enabled },
  });
  async function open(actor, id) {
    const handoff = await request(actor.path + `/installations/${id}/surfaces/dashboard/handoff`, { method: 'POST', token: actor.token });
    const url = new URL(handoff.url);
    const result = await request('/v1/oauth/token', {
      method: 'POST', origin: url.origin,
      body: { grant_type: 'authorization_code', code: url.searchParams.get('cc_code') },
    });
    return result.access_token;
  }

  await t.test('catalog validates safe routes and rolls back failed schema provisioning', async () => {
    assert.notEqual(contentHash(manifests.notes), contentHash({
      ...manifests.notes, surfaces: [{ ...manifests.notes.surfaces[0], title: 'Changed' }],
    }));
    const unsafe = structuredClone(manifests.notes);
    unsafe.surfaces[0].path = '//example.test/path';
    await publish(unsafe, 400);
    const failed = structuredClone(manifests.notes);
    failed.data.tables.notes.columns.id = { type: 'text' };
    await publish(failed, 400);
    await request('/v1/catalog/apps/' + failed.id, { token: owner.token, status: 404 });
    await Promise.all(Object.values(manifests).map(manifest => publish(manifest)));
  });

  let notes;
  let notesToken;
  let attachmentId;
  let agent;
  let mcp;
  await t.test('three manifests register routes and share only granted workspace data', async () => {
    const installed = await Promise.all(Object.values(manifests).map(manifest => install(owner, manifest)));
    [notes] = installed;
    await Promise.all(installed.map(id => enable(owner, id)));
    const [note, calendar, crm] = await Promise.all(installed.map(id => open(owner, id)));
    notesToken = note;
    const uploaded = await request('/v1/app/files', {
      method:'POST', token:note, status:201,
      body:{name:'retained.txt',base64:Buffer.from('Retained note file').toString('base64')},
    });
    attachmentId = uploaded.file.id;
    await request('/v1/app/data/notes', { method: 'POST', token: note, status: 201, body: { title: 'Persistent note', body: 'First workspace' } });
    const event = await request('/v1/app/data/events', { method: 'POST', token: calendar, status: 201, body: { title: 'First meeting', starts_at: '2027-01-01T10:00:00Z' } });
    const emitted = await request('/v1/app/events', { method: 'POST', token: calendar, status: 202, body: { event: 'calendar.event_created', payload: { eventId: event.row.id } } });
    assert.equal(emitted.event, 'calendar.event_created');
    await request('/v1/app/contacts', { method: 'POST', token: crm, status: 201, body: { name: 'Shared Customer', email: 'customer@example.test' } });
    const contacts = await request('/v1/app/contacts', { token: calendar });
    assert.equal(contacts.contacts[0].name, 'Shared Customer');
    await request('/v1/app/contacts', { token: note, status: 403 });
    await request(owner.path + '/installations', { token: other.token, status: 404 });
    await request(`/v1/catalog/apps?workspace=${owner.workspace}`, { token: other.token, status: 404 });
    const otherNotes = await install(other, manifests.notes);
    await enable(other, otherNotes);
    const result = await request('/v1/app/data/notes', { token: await open(other, otherNotes) });
    assert.deepEqual(result.rows, []);
  });

  await t.test('only an enrolled agent can discover granted tools, execute a read and leave a receipt', async () => {
    const enrollment = await request(owner.path + '/devices', {
      method: 'POST', token: owner.token, status: 201, body: { kind: 'device', label: 'Ghost fixture' },
    });
    await request('/v1/devices/heartbeat', { method: 'POST', token: enrollment.token });
    const { devices } = await request(owner.path + '/devices', { token: owner.token });
    assert.ok(devices[0].last_seen_at);
    assert.equal(devices[0].secret_hash, undefined);

    agent = await request(owner.path + '/devices', {
      method: 'POST', token: owner.token, status: 201,
      body: { kind: 'agent', label: 'MCP test client', capabilities: ['notes.list'] },
    });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', platform), {
      requestInit: { headers: { authorization: `Bearer ${agent.token}` } },
    });
    mcp = new Client({ name: 'acceptance-client', version: '1.0.0' });
    t.after(() => mcp.close());
    await mcp.connect(transport);
    assert.deepEqual((await mcp.listTools()).tools.map(tool => tool.name), ['notes.list']);
    const result = await mcp.callTool({ name: 'notes.list', arguments: {} });
    assert.equal(result.structuredContent.result[0].title, 'Persistent note');
    const denied = await mcp.callTool({ name: 'crm.contacts', arguments: {} });
    assert.equal(denied.isError, true);
    const tasks = await request(owner.path + '/agent-reads', { token: owner.token });
    assert.equal(tasks.tasks[0].id, result.structuredContent.receipt.id);
    await enable(owner, notes, false);
    await request('/v1/app/data/notes', { token: notesToken, status: 403 });
    assert.deepEqual((await mcp.listTools()).tools, []);
    await enable(owner, notes);
  });

  await t.test('a new provider can be added by configuration and is tenant-scoped', async () => {
    const model = httpServer(async (req, res) => {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer acceptance-model-key');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: `${body.model}: ${body.messages[0].content}` } }] }));
    }).listen(0, '127.0.0.1');
    servers.push(model);
    await once(model, 'listening');
    process.env.ACCEPTANCE_MODEL_KEY = 'acceptance-model-key';
    process.env.NEXTGENT_MODELS = JSON.stringify([{
      id: 'acceptance', profile: 'local', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      model: 'fixture', workspaceIds: [owner.workspace], apiKeyEnv: 'ACCEPTANCE_MODEL_KEY',
    }]);
    const { models } = await request(owner.path + '/models', { token: owner.token });
    assert.deepEqual(models.map(model => model.id), ['acceptance']);
    const endpoint = '/models/acceptance/complete';
    const completion = await request(owner.path + endpoint, { method: 'POST', token: owner.token, body: { prompt: 'hello' } });
    assert.equal(completion.text, 'fixture: hello');
    await request(other.path + endpoint, { method: 'POST', token: other.token, body: { prompt: 'hello' }, status: 404 });
  });

  await t.test('an app can upgrade independently, persist across restart and be reinstalled', async () => {
    const upgraded = structuredClone(manifests.notes);
    upgraded.version = '1.2.0';
    upgraded.data.tables.notes.columns.category = { type: 'text' };
    await publish(upgraded);
    const before = await request('/v1/app/data/notes', { token: notesToken });
    assert.equal(Object.hasOwn(before.rows[0], 'category'), false);
    await request(owner.path + `/installations/${notes}/update`, { method: 'POST', token: owner.token, body: { grants: ['contacts.write'] }, status: 400 });
    await request(owner.path + `/installations/${notes}/update`, { method: 'POST', token: owner.token, body: { grants: [] } });
    await request(`/v1/app/data/notes/${before.rows[0].id}`, { method: 'PATCH', token: notesToken, body: { category: 'work' } });

    const port = server.address().port;
    await mcp.close();
    await stop(server);
    await close();
    await connect({ url: process.env.DATABASE_URL });
    server = await listenPlatform(port);
    const saved = await request('/v1/app/data/notes', { token: notesToken });
    assert.equal(saved.rows[0].category, 'work');
    const removal = await request(owner.path + `/installations/${notes}`, { method: 'DELETE', token: owner.token });
    assert.equal(removal.retainedRows, 1);
    await request('/v1/app/data/notes', { token: notesToken, status: 403 });
    const replacement = await install(owner, upgraded);
    await enable(owner, replacement);
    const rows = await request('/v1/app/data/notes', { token: await open(owner, replacement) });
    assert.equal(rows.rows[0].title, 'Persistent note');
    const file = await fetch(platform + '/v1/app/files/' + attachmentId, {
      headers:{authorization:'Bearer '+await open(owner,replacement)},
    });
    assert.equal(file.status,200);
    assert.equal(await file.text(),'Retained note file');
    const enrollment = await one('select id from platform.devices where id = $1', [agent.device.id]);
    assert.equal(enrollment.id, agent.device.id);
    await request(owner.path + `/devices/${agent.device.id}`, { method: 'DELETE', token: owner.token });
    await request('/v1/devices/heartbeat', { method: 'POST', token: agent.token, status: 401 });
  });
});
