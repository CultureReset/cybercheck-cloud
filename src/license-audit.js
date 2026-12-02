// License classification and dependency-tree auditing. Pure functions plus one
// reader of an installed lockfile; nothing here touches the network.

import fs from 'node:fs';
import path from 'node:path';

const PERMISSIVE = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense', 'Python-2.0', 'PostgreSQL', 'Zlib', 'CC-BY-4.0']);
const WEAK = new Set(['MPL-2.0', 'LGPL-2.1', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'EPL-2.0']);
const STRONG = /^(A?GPL|GPL|SSPL|BUSL|Elastic|Commons-Clause|CC-BY-NC)/i;
const rank = { permissive: 0, 'weak-copyleft': 1, 'strong-copyleft': 2, unknown: 3 };

export function classifyOne(id) {
  const id1 = String(id ?? '').trim();
  if (PERMISSIVE.has(id1)) return 'permissive';
  if (WEAK.has(id1)) return 'weak-copyleft';
  if (STRONG.test(id1)) return 'strong-copyleft';
  return 'unknown';
}

// Evaluates an SPDX expression of ids joined by AND / OR, with parentheses. OR lets the
// consumer choose, so the best branch counts; AND requires both, so the worst counts.
export function classify(expression) {
  const tokens = String(expression ?? '').replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return 'unknown';
  let i = 0;
  const parseOr = () => { let best = parseAnd(); while (tokens[i] === 'OR') { i++; const r = parseAnd(); if (rank[r] < rank[best]) best = r; } return best; };
  const parseAnd = () => { let worst = parseAtom(); while (tokens[i] === 'AND') { i++; const r = parseAtom(); if (rank[r] > rank[worst]) worst = r; } return worst; };
  const parseAtom = () => {
    if (tokens[i] === '(') { i++; const r = parseOr(); if (tokens[i] === ')') i++; return r; }
    return classifyOne(tokens[i++]);
  };
  const result = parseOr();
  return i === tokens.length ? result : 'unknown';
}

// Reads every package in an installed tree via the lockfile (names, versions, whether
// it ships to production) and its license from the installed package.json.
export function auditInstalled(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const rows = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key) continue;
    let license = entry.license;
    if (!license) {
      try { license = JSON.parse(fs.readFileSync(path.join(root, key, 'package.json'), 'utf8')).license; } catch { /* not installed */ }
    }
    if (typeof license === 'object' && license) license = license.type;
    rows.push({ name: key.replace(/^.*node_modules\//, ''), version: entry.version, license: license ?? null,
      class: classify(license), dev: Boolean(entry.dev), optional: Boolean(entry.optional) });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export const summarize = rows => {
  const counts = {};
  for (const row of rows) counts[row.license ?? 'UNDECLARED'] = (counts[row.license ?? 'UNDECLARED'] ?? 0) + 1;
  return { total: rows.length, byLicense: counts, flagged: rows.filter(r => r.class !== 'permissive') };
};

// Root-level file names that mean something for supply-chain and hygiene review.
export function inspectRootListing(names) {
  const has = re => names.some(n => re.test(n));
  return {
    license_file: has(/^(LICEN[CS]E|COPYING)(\.|$)/i),
    dependency_manifest: names.filter(n => /^(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle)$/.test(n)),
    lockfile: has(/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|go\.sum|Cargo\.lock|Gemfile\.lock|uv\.lock)$/),
    container: has(/^(Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/i),
    ci: names.includes('.github'),
    security_policy: has(/^SECURITY\.md$/i),
    // A committed environment file is a secrets-hygiene finding by name alone; its content is never read.
    committed_env_file: names.filter(n => /^\.env($|\.)/.test(n) && !/\.(example|sample|template)$/.test(n)),
  };
}
