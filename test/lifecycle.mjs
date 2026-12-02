import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { connect, close, one, q } from '../src/db.js';
import { publish, detail, knownPermissions } from '../src/catalog.js';
import { install, setEnabled, update } from '../src/installs.js';
import { validate } from '../src/manifest.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import * as appdata from '../src/appdata.js';
import { generatePublisherKey, signRelease, registerPublisherKey, revokePublisherKey } from '../src/release-signing.js';
import { contentHash } from '../src/manifest.js';
import { render } from '../bin/manifest-spec.mjs';
import fs from 'node:fs';

const run = promisify(execFile);

test('extension lifecycle: signed releases, retired and dropped columns, templates, SDK, spec', { timeout: 60000 }, async t => {
  await connect();
  const uid = randomUUID().replace(/-/g, '').slice(0, 10);
  const owner = await register({ name: 'L', email: 'l-' + uid + '@example.test', password: 'lifecycle-password-1', organizationName: 'L ' + uid });
  const session = await createSession(owner.user.id);
  const server = createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  process.env.PLATFORM_URL = base;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nextgent-lifecycle-'));
  t.after(async () => {
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
    await close(); await rm(dir, { recursive: true, force: true });
    delete process.env.NEXTGENT_REQUIRE_SIGNED_RELEASES;
  });
  const publisher = 'life' + uid;
  const manifest = (name, version, extra = {}) => ({
    schema_version: 1, id: `${publisher}.${name}`, name, version, publisher,
    runtime: { type: 'service', base_url: 'http://127.0.0.1:49999' }, ...extra,
  });

  await t.test('a release signed by a registered publisher key is attributed; every forgery is refused', async () => {
    const key = generatePublisherKey();
    await registerPublisherKey({ publisher, publicPem: key.publicPem });
    const m = manifest('signed', '1.0.0');
    const fields = { appId: m.id, version: m.version, contentHash: contentHash(m) };
    const good = { keyId: key.keyId, value: signRelease(key.privatePem, fields) };
    const result = await publish({ manifest: m, signature: good });
    assert.equal(result.signedBy, key.keyId);
    const shown = await detail(m.id);
    assert.equal(shown.signed, true); assert.equal(shown.signingKeyId, key.keyId);
    const stored = await one('select signature from platform.app_versions where signing_key_id=$1 order by published_at desc limit 1', [key.keyId]);
    assert.equal(stored.signature, good.value);

    const next = manifest('signed', '1.0.1');
    // A valid signature for another version, another content, another publisher's key, a revoked key, garbage.
    const forged = { keyId: key.keyId, value: signRelease(key.privatePem, fields) };
    await assert.rejects(publish({ manifest: next, signature: forged }), e => e.status === 403);
    await assert.rejects(publish({ manifest: { ...next, summary: 'changed' }, signature: { keyId: key.keyId, value: signRelease(key.privatePem, { ...fields, version: '1.0.1' }) } }), e => e.status === 403);
    const other = generatePublisherKey();
    await registerPublisherKey({ publisher: 'someoneelse', publicPem: other.publicPem });
    const nf = { appId: next.id, version: next.version, contentHash: contentHash(next) };
    await assert.rejects(publish({ manifest: next, signature: { keyId: other.keyId, value: signRelease(other.privatePem, nf) } }), e => e.status === 403);
    await assert.rejects(publish({ manifest: next, signature: { keyId: key.keyId, value: 'bm90LWEtc2lnbmF0dXJl' } }), e => e.status === 403);
    await assert.rejects(publish({ manifest: next, signature: { keyId: key.keyId } }), e => e.status === 400);
    assert.deepEqual(await revokePublisherKey({ publisher, keyId: key.keyId }), { revoked: true });
    await assert.rejects(publish({ manifest: next, signature: { keyId: key.keyId, value: signRelease(key.privatePem, nf) } }), e => e.status === 403);
    await assert.rejects(registerPublisherKey({ publisher, publicPem: 'nope' }), e => e.status === 400);
    assert.equal((await one("select count(*)::int as n from platform.app_versions v join platform.apps a on a.id=v.app_row_id where a.app_id=$1", [m.id])).n, 1);
  });

  await t.test('requiring signatures refuses unsigned releases, and makes the signature the production publish authority', async () => {
    assert.equal((await publish({ manifest: manifest('unsigned', '1.0.0') })).signedBy, null);
    process.env.NEXTGENT_REQUIRE_SIGNED_RELEASES = 'true';
    await assert.rejects(publish({ manifest: manifest('unsigned', '1.0.1') }), e => e.status === 403);
    const key = generatePublisherKey();
    await registerPublisherKey({ publisher, publicPem: key.publicPem });
    const m = manifest('viahttp', '1.0.0');
    const signature = { keyId: key.keyId, value: signRelease(key.privatePem, { appId: m.id, version: m.version, contentHash: contentHash(m) }) };
    const post = body => fetch(base + '/v1/catalog/publish', { method: 'POST', headers: { authorization: 'Bearer ' + session.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.equal((await post({ manifest: manifest('viahttp', '1.0.0') })).status, 403);
      assert.equal((await post({ manifest: m, signature })).status, 201);
      delete process.env.NEXTGENT_REQUIRE_SIGNED_RELEASES;
      assert.equal((await post({ manifest: manifest('viahttp', '1.0.1'), signature: undefined })).status, 403, 'production without required signing stays closed');
    } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
  });

  await t.test('omitting a column retires it; dropping it is confirmed, blocked while pinned, archived and logged', async () => {
    const table = cols => ({ data: { namespace: 'life_' + uid, delete_on_uninstall: false, tables: { items: { columns: cols } } } });
    const v1 = manifest('data', '1.0.0', table({ title: { type: 'text', required: true }, legacy: { type: 'text', required: true } }));
    await publish({ manifest: v1 });
    const installed = await install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: v1.id, grants: [] });
    await setEnabled({ workspaceId: owner.workspace.id, userId: owner.user.id, installationId: installed.installationId, enabled: true });
    const ctx = { namespace: 'life_' + uid, table: 'items', workspaceId: owner.workspace.id, installationId: installed.installationId };
    await appdata.insert({ ...ctx, values: { title: 'first', legacy: 'old data' } });

    const v2 = manifest('data', '2.0.0', table({ title: { type: 'text', required: true } }));
    await publish({ manifest: v2 });
    const meta = await one("select columns, retired_columns from platform.provisioned_tables where namespace=$1", ['life_' + uid]);
    assert.deepEqual(Object.keys(meta.columns), ['title']); assert.deepEqual(Object.keys(meta.retired_columns), ['legacy']);
    // New-version writes no longer need the retired NOT NULL column; the pinned old version still reads it.
    await appdata.insert({ ...ctx, values: { title: 'second' }, declaredColumns: ['title'] });
    const old = await appdata.select({ ...ctx, declaredColumns: ['title', 'legacy'] });
    assert.ok(old.some(row => row.legacy === 'old data'));
    await assert.rejects(appdata.select({ ...ctx, declaredColumns: ['title', 'legacy'], where: { nothing: 1 } }), e => e.status === 400);

    const drop = confirm => appdata.dropRetiredColumn({ namespace: 'life_' + uid, table: 'items', column: 'legacy', confirm });
    await assert.rejects(drop('yes please'), e => e.status === 400 && /Confirmation must be exactly/.test(e.message));
    await assert.rejects(drop(appdata.dropConfirmation('life_' + uid, 'items', 'legacy')), e => e.status === 400 && /still run a version/.test(e.message));
    await assert.rejects(appdata.dropRetiredColumn({ namespace: 'life_' + uid, table: 'items', column: 'title', confirm: appdata.dropConfirmation('life_' + uid, 'items', 'title') }), e => /Only a retired column/.test(e.message));

    await update({ workspaceId: owner.workspace.id, installationId: installed.installationId, userId: owner.user.id, grants: [] });
    const dropped = await drop(appdata.dropConfirmation('life_' + uid, 'items', 'legacy'));
    assert.equal(dropped.rowsArchived, 2);
    const archived = await q(`select value from ${dropped.archiveTable} order by value nulls last`);
    assert.deepEqual(archived.map(r => r.value), ['old data', null]);
    assert.equal((await one("select count(*)::int as n from information_schema.columns where table_schema='appdata' and column_name='legacy'")).n, 0);
    assert.equal((await one('select retired_columns from platform.provisioned_tables where namespace=$1', ['life_' + uid])).retired_columns.legacy, undefined);
    const logged = await one('select * from platform.destructive_migrations where namespace=$1', ['life_' + uid]);
    assert.equal(logged.column_name, 'legacy'); assert.equal(Number(logged.rows_archived), 2);
  });

  await t.test('a retired column can return only with its original type and as optional; type changes stay refused', async () => {
    const ns = 'lifeb_' + uid;
    const table = cols => ({ data: { namespace: ns, tables: { items: { columns: cols } } } });
    await publish({ manifest: manifest('back', '1.0.0', table({ a: { type: 'text', required: true }, b: { type: 'integer' } })) });
    await publish({ manifest: manifest('back', '1.1.0', table({ a: { type: 'text', required: true } })) });
    await assert.rejects(publish({ manifest: manifest('back', '1.2.0', table({ a: { type: 'text', required: true }, b: { type: 'text' } })) }), e => e.status === 400);
    await assert.rejects(publish({ manifest: manifest('back', '1.2.0', table({ a: { type: 'text', required: true }, b: { type: 'integer', required: true } })) }), e => e.status === 400);
    await publish({ manifest: manifest('back', '1.2.0', table({ a: { type: 'text', required: true }, b: { type: 'integer' } })) });
    const meta = await one('select columns, retired_columns from platform.provisioned_tables where namespace=$1', [ns]);
    assert.deepEqual(Object.keys(meta.columns).sort(), ['a', 'b']); assert.deepEqual(meta.retired_columns, {});
    await assert.rejects(publish({ manifest: manifest('back', '1.3.0', table({ a: { type: 'integer', required: true }, b: { type: 'integer' } })) }), e => e.status === 400);
  });

  await t.test('every template scaffolds an app the platform accepts, and unknown templates are refused', async () => {
    const known = await knownPermissions();
    const templates = await readdir('templates');
    assert.deepEqual(templates.sort(), ['app', 'public-form', 'service']);
    for (const template of templates) {
      const target = path.join(dir, template);
      await run(process.execPath, ['bin/cc.mjs', 'init', target, '--publisher', 'testing', '--name', 'Scaffolded', '--template', template]);
      const scaffolded = JSON.parse(await readFile(path.join(target, 'manifest.json'), 'utf8'));
      // `cc publish` supplies the address; a scaffold deliberately has none.
      const runtime = scaffolded.runtime.type === 'service' ? { ...scaffolded.runtime, base_url: 'https://svc.example.test' } : { ...scaffolded.runtime, url: 'https://app.example.test' };
      validate({ ...scaffolded, runtime }, { knownPermissions: known });
      assert.ok(!(await readFile(path.join(target, 'manifest.json'), 'utf8')).includes('__'), template + ' left a placeholder');
    }
    assert.ok((await stat(path.join(dir, 'service', 'server.js'))).isFile());
    await assert.rejects(run(process.execPath, ['bin/cc.mjs', 'init', path.join(dir, 'x'), '--publisher', 'testing', '--template', '../app']), /Unknown template/);
    const ignore = await readFile(path.join(dir, 'service', '.gitignore'), 'utf8');
    assert.match(ignore, /\*\.key/);
  });

  await t.test('cc keygen and cc publish --sign-key produce a release the platform verifies', async () => {
    await run(process.execPath, ['bin/cc.mjs', 'keygen', path.join(dir, 'keys')]);
    const files = await readdir(path.join(dir, 'keys'));
    const pub = files.find(f => f.endsWith('.pub.pem')), priv = files.find(f => f.endsWith('.key'));
    assert.equal((await stat(path.join(dir, 'keys', priv))).mode & 0o777, 0o600);
    await registerPublisherKey({ publisher, publicPem: await readFile(path.join(dir, 'keys', pub), 'utf8') });
    await mkdtemp(path.join(dir, 'cfg-')).then(async cfg => {
      await fs.promises.mkdir(path.join(cfg, 'cybercheck'), { recursive: true });
      await fs.promises.writeFile(path.join(cfg, 'cybercheck', 'credentials.json'), JSON.stringify({ [base]: { token: session.token } }), { mode: 0o600 });
      const app = path.join(dir, 'signme');
      await fs.promises.mkdir(app, { recursive: true });
      await fs.promises.writeFile(path.join(app, 'manifest.json'), JSON.stringify(manifest('cli', '1.0.0')));
      const out = await run(process.execPath, ['bin/cc.mjs', 'publish', '--dir', app, '--sign-key', path.join(dir, 'keys', priv)],
        { env: { ...process.env, CC_PLATFORM: base, XDG_CONFIG_HOME: cfg } });
      assert.match(out.stdout, /Published/);
      assert.equal((await detail(`${publisher}.cli`)).signed, true);
    });
  });

  await t.test('an app reads only its own scheduled tasks through the SDK route', async () => {
    const m = manifest('sdk', '1.0.0', { permissions: [
      { id: 'tasks.schedule', reason: 'Schedule reminders for the SDK test.' },
      { id: 'notifications.create', reason: 'Deliver reminders for the SDK test.' }] });
    await publish({ manifest: m });
    const mine = await install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: m.id, grants: ['tasks.schedule', 'notifications.create'] });
    await setEnabled({ workspaceId: owner.workspace.id, userId: owner.user.id, installationId: mine.installationId, enabled: true });
    const token = async installation => (await (await fetch(base + '/v1/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', installation_id: installation.installationId, client_secret: installation.clientSecret }) })).json()).access_token;
    const mineToken = await token(mine);
    const created = await (await fetch(base + '/v1/app/tasks', { method: 'POST', headers: { authorization: 'Bearer ' + mineToken, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { title: 't', body: 'b' }, runAt: new Date(Date.now() + 3600e3).toISOString(), idempotencyKey: 'sdk-' + uid }) })).json();
    const get = (id, bearer) => fetch(base + '/v1/app/tasks/' + id, { headers: { authorization: 'Bearer ' + bearer } });
    const own = await get(created.task.id, mineToken);
    assert.equal(own.status, 200);
    assert.equal((await own.json()).task.state, 'queued');
    // A different installation in the same workspace cannot see it, nor a malformed id.
    const m2 = manifest('sdk2', '1.0.0', { permissions: m.permissions });
    await publish({ manifest: m2 });
    const theirs = await install({ workspaceId: owner.workspace.id, userId: owner.user.id, appId: m2.id, grants: ['tasks.schedule', 'notifications.create'] });
    await setEnabled({ workspaceId: owner.workspace.id, userId: owner.user.id, installationId: theirs.installationId, enabled: true });
    assert.equal((await get(created.task.id, await token(theirs))).status, 404);
    assert.equal((await get('not-a-uuid', mineToken)).status, 404);
  });

  await t.test('the written manifest specification matches the schema, and the Python client compiles', async () => {
    assert.equal(fs.readFileSync('docs/manifest-spec.md', 'utf8'), render());
    await run('python3', ['-m', 'py_compile', 'sdk/python/nextgent.py']);
  });
});
