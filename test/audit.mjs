import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { classify, auditInstalled, summarize, inspectRootListing } from '../src/license-audit.js';

test('repository audit: license classification and root-listing inspection', async t => {
  await t.test('SPDX expressions: OR takes the best branch, AND the worst, unknown stays unknown', () => {
    assert.equal(classify('MIT'), 'permissive');
    assert.equal(classify('(MIT OR Apache-2.0)'), 'permissive');
    assert.equal(classify('GPL-3.0-only OR MIT'), 'permissive');
    assert.equal(classify('MIT AND GPL-3.0-only'), 'strong-copyleft');
    assert.equal(classify('MIT AND (Apache-2.0 OR AGPL-3.0)'), 'permissive');
    assert.equal(classify('MPL-2.0'), 'weak-copyleft');
    assert.equal(classify('SSPL-1.0'), 'strong-copyleft');
    assert.equal(classify('UNLICENSED'), 'unknown');
    assert.equal(classify('SEE LICENSE IN LICENSE.md'), 'unknown');
    assert.equal(classify(null), 'unknown');
    assert.equal(classify('(MIT'), 'permissive', 'an unbalanced parenthesis does not change a single known id');
  });

  await t.test('an installed tree is read from the lockfile and package.json, and non-permissive entries are flagged', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-'));
    try {
      const pkg = (name, license) => { fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true }); fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, license })); };
      pkg('a', 'MIT'); pkg('b', 'GPL-3.0-only'); pkg('c', undefined); pkg('d', { type: 'ISC' });
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '2.0.0', dev: true },
        'node_modules/c': { version: '3.0.0' }, 'node_modules/d': { version: '4.0.0', license: 'ISC' }, 'node_modules/@s/missing': { version: '5.0.0' } } }));
      const rows = auditInstalled(dir);
      const by = Object.fromEntries(rows.map(r => [r.name, r]));
      assert.equal(by.a.class, 'permissive'); assert.equal(by.b.class, 'strong-copyleft'); assert.equal(by.b.dev, true);
      assert.equal(by.c.license, null); assert.equal(by.c.class, 'unknown');
      assert.equal(by['@s/missing'].class, 'unknown', 'an uninstalled package is flagged rather than assumed fine');
      assert.deepEqual(summarize(rows).flagged.map(r => r.name).sort(), ['@s/missing', 'b', 'c']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test("this repository's own runtime tree has no copyleft or undeclared licenses", () => {
    const root = path.join(import.meta.dirname, '..');
    const rows = auditInstalled(root).filter(r => !r.dev && !r.optional);
    assert.ok(rows.length > 20);
    assert.deepEqual(rows.filter(r => r.class !== 'permissive').map(r => `${r.name} ${r.license}`), []);
  });

  await t.test('root listings: lockfiles, license files and committed environment files are detected by name only', () => {
    const r = inspectRootListing(['package.json', 'LICENSE', '.env', '.env.example', '.github', 'Dockerfile']);
    assert.equal(r.license_file, true); assert.equal(r.lockfile, false); assert.deepEqual(r.dependency_manifest, ['package.json']);
    assert.deepEqual(r.committed_env_file, ['.env'], 'an example file is not a finding');
    assert.equal(r.ci, true); assert.equal(r.container, true);
    assert.equal(inspectRootListing(['go.mod', 'go.sum']).lockfile, true);
    assert.equal(inspectRootListing([]).license_file, false);
  });
});
