import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import express from 'express';
import Ajv from 'ajv/dist/2020.js';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { connect, close } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { publish } from '../src/catalog.js';
import { install, setEnabled } from '../src/installs.js';

test('NODE and GCR: catalog feed contract and external tenant mapping', { timeout: 30000 }, async t => {
  await connect();
  const servers = [];
  const listen = async app => { const s = app.listen(0, '127.0.0.1'); servers.push(s); await once(s, 'listening'); return 'http://127.0.0.1:' + s.address().port; };
  const uid = randomUUID().replace(/-/g, '').slice(0, 12);
  const mk = async (name) => register({ name, email: `${name}-${uid}@example.test`, password: 'node-gcr-password-1', organizationName: `${name} ${uid}` });
  const alice = await mk('alice'), bob = await mk('bob');
  const sessions = { alice: (await createSession(alice.user.id)).token, bob: (await createSession(bob.user.id)).token };
  const keys = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'k1', alg: 'RS256', use: 'sig' };
  const idp = express(); idp.get('/jwks', (_req, res) => res.json({ keys: [jwk] }));
  const issuer = await listen(idp);
  process.env.NEXTGENT_IDENTITY_PROVIDERS = JSON.stringify([
    { id: 'gcr', issuer, audience: 'authenticated', jwksUrl: issuer + '/jwks', tenantClaim: 'app_metadata.business_id' },
    { id: 'plain', issuer: issuer + '/plain', audience: 'authenticated', jwksUrl: issuer + '/jwks' },
  ]);
  const jwt = (subject, claims = {}, iss = issuer) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(iss).setSubject(subject).setAudience('authenticated').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
  const base = await listen(createServer());
  process.env.PLATFORM_URL = base;
  t.after(async () => { await Promise.all(servers.map(s => new Promise(r => { s.close(r); s.closeAllConnections(); }))); await close(); delete process.env.NEXTGENT_IDENTITY_PROVIDERS; });
  const call = async (path, { method = 'GET', body, as = 'alice', token } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(token !== null && { authorization: 'Bearer ' + (token ?? sessions[as]) }), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const ws = '/v1/workspaces/' + alice.workspace.id;
  const business = 'business-' + uid;

  await t.test('the NODE catalog feed conforms to its published contract and splits installed from available', async () => {
    const manifest = { schema_version: 1, id: `nodegcr.demo${uid}`, name: 'Demo', version: '1.0.0', publisher: 'nodegcr', icon: 'D',
      runtime: { type: 'hosted', url: 'https://demo.example.test' },
      surfaces: [{ id: 'main', kind: 'dashboard', title: 'Demo', path: '/index.html' }], permissions: [] };
    await publish({ manifest });
    const other = { ...manifest, id: `nodegcr.other${uid}`, name: 'Other', surfaces: [{ id: 'main', kind: 'dashboard', title: 'Other', path: '/index.html' }] };
    await publish({ manifest: other });
    const mine = await install({ workspaceId: alice.workspace.id, userId: alice.user.id, appId: manifest.id, grants: [] });
    await setEnabled({ workspaceId: alice.workspace.id, userId: alice.user.id, installationId: mine.installationId, enabled: true });
    const feed = await call(ws + '/node/catalog');
    assert.equal(feed.status, 200);
    const validate = new Ajv({ strict: false }).compile(JSON.parse(fs.readFileSync('contract/node-catalog.v1.json', 'utf8')));
    assert.ok(validate(feed.body), JSON.stringify(validate.errors));
    assert.equal(feed.body.platformUrl, base);
    const entry = feed.body.installed.find(i => i.appId === manifest.id);
    assert.equal(entry.surfaces[0].openPath, `${ws}/installations/${mine.installationId}/surfaces/main/handoff`);
    assert.ok(feed.body.available.some(a => a.appId === other.id));
    assert.ok(!feed.body.available.some(a => a.appId === manifest.id), 'an installed app is not also offered');
    // The advertised openPath really is the handoff route: it yields a one-time code URL.
    const opened = await call(entry.surfaces[0].openPath, { method: 'POST', body: {} });
    assert.equal(opened.status, 200);
    assert.match(opened.body.url, /cc_code=/);
    assert.equal((await call(ws + '/node/catalog', { as: 'bob' })).status, 404, 'another tenant cannot read the feed');
    assert.equal((await call(ws + '/node/catalog', { token: null })).status, 401);
  });

  await t.test('mapping a tenant needs a linked identity, a tenant claim and workspace administration', async () => {
    const aliceToken = await jwt('alice-gcr', { app_metadata: { business_id: business } });
    const body = token => ({ providerId: 'gcr', token });
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: body(aliceToken) })).status, 401, 'identity not linked yet');
    assert.equal((await call('/v1/auth/link-external', { method: 'POST', body: body(aliceToken) })).status, 201);
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: body(await jwt('alice-gcr')) })).status, 400, 'token without a tenant claim');
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: { providerId: 'plain', token: await jwt('x', {}, issuer + '/plain') } })).status, 400, 'provider without a tenant claim configured');
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: body(aliceToken), as: 'bob' })).status, 404);
    const mapped = await call(ws + '/external-tenants', { method: 'POST', body: body(aliceToken) });
    assert.equal(mapped.status, 201); assert.equal(mapped.body.tenant, business);
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: body(aliceToken) })).status, 201, 'mapping again is idempotent');
    assert.equal((await call(ws + '/external-tenants')).body.tenants.length, 1);
  });

  await t.test('exchange returns the mapped workspace only to a member of it; others learn nothing', async () => {
    const exchange = token => call('/v1/auth/exchange-external', { method: 'POST', body: { providerId: 'gcr', token }, token: null });
    const own = await exchange(await jwt('alice-gcr', { app_metadata: { business_id: business } }));
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.tenant, { ref: business, workspace: { id: alice.workspace.id, name: alice.workspace.name } });
    // Bob links his own identity, then presents a token naming Alice's business.
    const bobToken = await jwt('bob-gcr', { app_metadata: { business_id: business } });
    assert.equal((await call('/v1/auth/link-external', { method: 'POST', body: { providerId: 'gcr', token: bobToken }, as: 'bob' })).status, 201);
    const intruder = await exchange(bobToken);
    assert.equal(intruder.status, 200); assert.deepEqual(intruder.body.tenant, { ref: business, workspace: null });
    assert.equal((await call(ws, { token: intruder.body.session.token })).status, 404, 'the session grants nothing in the mapped workspace');
    const noTenant = await exchange(await jwt('alice-gcr'));
    assert.equal(noTenant.body.tenant, null);
    assert.equal((await exchange(await jwt('alice-gcr', { app_metadata: { business_id: 'unmapped' } }))).body.tenant.workspace, null);
  });

  await t.test('a tenant maps to one workspace and a workspace to one tenant per provider', async () => {
    const bobWs = '/v1/workspaces/' + bob.workspace.id;
    const contested = await jwt('bob-gcr', { app_metadata: { business_id: business } });
    assert.equal((await call(bobWs + '/external-tenants', { method: 'POST', body: { providerId: 'gcr', token: contested }, as: 'bob' })).status, 409, 'tenant already mapped elsewhere');
    const second = await jwt('alice-gcr', { app_metadata: { business_id: 'second-' + uid } });
    assert.equal((await call(ws + '/external-tenants', { method: 'POST', body: { providerId: 'gcr', token: second } })).status, 409, 'workspace already has a tenant for this provider');
    assert.equal((await call(ws + '/external-tenants/gcr', { method: 'DELETE' })).status, 200);
    assert.equal((await call(ws + '/external-tenants')).body.tenants.length, 0);
    const own = await call('/v1/auth/exchange-external', { method: 'POST', body: { providerId: 'gcr', token: await jwt('alice-gcr', { app_metadata: { business_id: business } }) }, token: null });
    assert.equal(own.body.tenant.workspace, null, 'after unmapping, the tenant resolves to nothing');
  });
});
