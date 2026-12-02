import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { connect, close, one, q } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';

test('hybrid: pairing, authoritative change log, offline replay, conflicts and revocation propagation', { timeout: 30000 }, async t => {
  await connect();
  const uid = randomUUID();
  const owner = await register({ name: 'H', email: 'h-' + uid + '@example.test', password: 'hybrid-password-1', organizationName: 'H ' + uid });
  const other = await register({ name: 'O', email: 'o-' + uid + '@example.test', password: 'hybrid-password-2', organizationName: 'O ' + uid });
  const session = await createSession(owner.user.id);
  const otherSession = await createSession(other.user.id);
  const server = createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => { await new Promise(r => { server.close(r); server.closeAllConnections(); }); await close(); });
  const call = async (path, { method = 'GET', body, token = session.token } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const ws = '/v1/workspaces/' + owner.workspace.id;
  const pair = async (label = 'Phone') => {
    const code = (await call(ws + '/pairing-codes', { method: 'POST', body: { label } })).body;
    const paired = await call('/v1/pair', { method: 'POST', body: { code: code.code }, token: null });
    return { code, ...paired };
  };
  const op = (entityId, baseVersion, payload, extra = {}) => ({ opId: randomUUID(), entity: 'notes', entityId, op: 'upsert', baseVersion, payload, ...extra });

  const a = await pair('Phone A'), b = await pair('Tablet B');
  await t.test('a one-time pairing code creates one device, once, in the right workspace', async () => {
    assert.equal(a.status, 201); assert.equal(a.body.device.workspace_id, owner.workspace.id); assert.equal(a.body.device.kind, 'device');
    assert.match(a.body.token, /^ngd_/);
    assert.equal((await call('/v1/pair', { method: 'POST', body: { code: a.code.code }, token: null })).status, 403, 'reuse refused');
    assert.equal((await call('/v1/pair', { method: 'POST', body: { code: 'ngp_' + 'x'.repeat(43) }, token: null })).status, 403);
    assert.equal((await call('/v1/pair', { method: 'POST', body: { code: 'bad' }, token: null })).status, 400);
    const stored = await one('select code_hash from platform.pairing_codes where id=$1', [a.code.id]);
    assert.ok(!stored.code_hash.includes(a.code.code), 'only a hash of the code is stored');
    await q("update platform.pairing_codes set expires_at = now() - interval '1 minute' where id=$1", [(await call(ws + '/pairing-codes', { method: 'POST', body: { label: 'late' } })).body.id]);
    assert.equal((await call(ws + '/pairing-codes', { method: 'POST', body: { label: 'x', kind: 'device', capabilities: ['a.b'] } })).status, 400);
    assert.equal((await call(ws + '/pairing-codes', { method: 'POST', body: { label: 'x' }, token: otherSession.token })).status, 404, 'another workspace cannot mint codes here');
  });

  await t.test('pushes get dense server sequence numbers and every device sees the same ordered log', async () => {
    const pushed = await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [op('n1', 0, { text: 'one' }), op('n2', 0, { text: 'two' })] } });
    assert.deepEqual(pushed.body.results.map(r => [r.status, r.seq, r.version]), [['applied', 1, 1], ['applied', 2, 1]]);
    const pulled = await call('/v1/sync/pull?since=0', { token: b.body.token });
    assert.deepEqual(pulled.body.changes.map(c => [c.seq, c.entity_id, c.version]), [[1, 'n1', 1], [2, 'n2', 1]]);
    assert.equal(pulled.body.head, 2); assert.equal(pulled.body.more, false);
    const tail = await call('/v1/sync/pull?since=1&limit=1', { token: b.body.token });
    assert.deepEqual(tail.body.changes.map(c => c.seq), [2]);
    assert.equal((await call('/v1/sync/pull?since=-1', { token: b.body.token })).status, 400);
  });

  await t.test('an offline replay is idempotent, in order, and a repeat returns its first outcome', async () => {
    const queue = [op('n1', 1, { text: 'one edited' }), op('n1', 2, { text: 'one edited twice' })];
    const first = await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: queue } });
    assert.deepEqual(first.body.results.map(r => [r.status, r.version]), [['applied', 2], ['applied', 3]]);
    const replay = await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: queue } });
    assert.deepEqual(replay.body.results.map(r => [r.status, r.version]), [['duplicate', 2], ['duplicate', 3]]);
    assert.equal((await call('/v1/sync/pull?since=0', { token: b.body.token })).body.head, 4, 'nothing was applied twice');
    const reused = await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [{ ...op('n2', 1, { text: 'x' }), opId: queue[0].opId }] } });
    assert.equal(reused.status, 409, 'an opId cannot be reused for a different operation');
  });

  await t.test('a stale base version is a conflict: nothing applied, server state returned, attempt recorded', async () => {
    const stale = op('n1', 1, { text: 'written offline from version 1' });
    const fresh = op('n3', 0, { text: 'independent' });
    const result = await call('/v1/sync/push', { method: 'POST', token: b.body.token, body: { ops: [stale, fresh] } });
    assert.equal(result.body.results[0].status, 'conflict');
    assert.equal(result.body.results[0].serverVersion, 3);
    assert.deepEqual(result.body.results[0].server.payload, { text: 'one edited twice' });
    assert.equal(result.body.results[1].status, 'applied', 'independent ops in the batch still apply');
    assert.equal((await one("select payload from platform.sync_records where workspace_id=$1 and entity_id='n1'", [owner.workspace.id])).payload.text, 'one edited twice');
    const conflicts = (await call(ws + '/sync/conflicts')).body.conflicts;
    assert.equal(conflicts.length, 1); assert.deepEqual(conflicts[0].attempted, { text: 'written offline from version 1' });
    // The client resolves by re-basing on the server version.
    const resolved = await call('/v1/sync/push', { method: 'POST', token: b.body.token, body: { ops: [op('n1', 3, { text: 'merged' })] } });
    assert.equal(resolved.body.results[0].status, 'applied'); assert.equal(resolved.body.results[0].version, 4);
    // Creating something that already exists, or deleting something absent, is also a conflict.
    const clash = await call('/v1/sync/push', { method: 'POST', token: b.body.token, body: { ops: [op('n1', 0, { text: 'again' }), { opId: randomUUID(), entity: 'notes', entityId: 'ghost', op: 'delete', baseVersion: 0 }] } });
    assert.deepEqual(clash.body.results.map(r => r.status), ['conflict', 'conflict']);
    const del = await call('/v1/sync/push', { method: 'POST', token: b.body.token, body: { ops: [{ opId: randomUUID(), entity: 'notes', entityId: 'n2', op: 'delete', baseVersion: 1 }] } });
    assert.equal(del.body.results[0].status, 'applied');
    const afterDelete = await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [op('n2', 1, { text: 'edit a deleted note' })] } });
    assert.equal(afterDelete.body.results[0].status, 'conflict');
  });

  await t.test('validation: malformed ops, oversized batches, the system entity and foreign tenants', async () => {
    for (const bad of [{ ...op('x', 0, {}), opId: 'nope' }, { ...op('x', 0, {}), entity: 'Bad Name' }, op('x', -1, {}), op('x', 0, [1]), op('x', 0, { big: 'x'.repeat(70000) }),
      { ...op('x', 0, {}), entity: 'platform.device' }]) {
      assert.equal((await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [bad] } })).status, 400);
    }
    assert.equal((await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: Array.from({ length: 201 }, (_, i) => op('m' + i, 0, {})) } })).status, 400);
    assert.equal((await call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [] } })).status, 400);
    // A device of another workspace sees an empty log, and a user session is not a device token.
    const foreign = await (async () => {
      const code = (await fetch(base + '/v1/workspaces/' + other.workspace.id + '/pairing-codes', { method: 'POST', headers: { authorization: 'Bearer ' + otherSession.token, 'content-type': 'application/json' }, body: JSON.stringify({ label: 'Foreign' }) }).then(r => r.json()));
      return (await call('/v1/pair', { method: 'POST', body: { code: code.code }, token: null })).body.token;
    })();
    assert.equal((await call('/v1/sync/pull?since=0', { token: foreign })).body.head, 0);
    assert.equal((await call('/v1/sync/pull?since=0', { token: session.token })).status, 401);
  });

  await t.test('revoking a device stops it at once and is announced in the log to the others', async () => {
    const before = (await call('/v1/sync/pull?since=0', { token: a.body.token })).body.head;
    const revoked = await call(ws + '/devices/' + b.body.device.id, { method: 'DELETE' });
    assert.equal(revoked.status, 200); assert.equal(revoked.body.revoked, b.body.device.id);
    assert.equal((await call('/v1/sync/pull?since=0', { token: b.body.token })).status, 401);
    const queued = await call('/v1/sync/push', { method: 'POST', token: b.body.token, body: { ops: [op('late', 0, { text: 'offline edit from a revoked device' })] } });
    assert.equal(queued.status, 401, 'a revoked device cannot replay its offline queue');
    assert.equal(await one("select 1 from platform.sync_records where entity_id='late'"), null);
    const feed = (await call('/v1/sync/pull?since=' + before, { token: a.body.token })).body.changes;
    assert.equal(feed.length, 1);
    assert.deepEqual([feed[0].entity, feed[0].entity_id, feed[0].op, feed[0].payload.reason], ['platform.device', b.body.device.id, 'delete', 'revoked']);
    assert.equal((await call(ws + '/devices/' + b.body.device.id, { method: 'DELETE' })).status, 404);
  });

  await t.test('concurrent pushes to one record serialise: exactly one wins, the rest conflict', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      call('/v1/sync/push', { method: 'POST', token: a.body.token, body: { ops: [op('race', 0, { writer: i })] } })));
    const statuses = results.map(r => r.body.results[0].status).sort();
    assert.deepEqual(statuses, ['applied', 'conflict', 'conflict', 'conflict', 'conflict', 'conflict']);
    const seqs = (await q('select seq from platform.change_log where workspace_id=$1 order by seq', [owner.workspace.id])).map(r => Number(r.seq));
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'the log has no gaps or duplicates');
  });
});
