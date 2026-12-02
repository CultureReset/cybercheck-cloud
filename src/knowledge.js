// Knowledge and memory.
//
// Two retrieval sources behind one contract:
//   - connectors: an MCP search tool on an external index (for example Onyx),
//     usable only for accounts a workspace member has recorded consent for;
//   - memories: a tenant-scoped store inside the platform with full-text search.
//
// Both return the same shape, so callers (and agents) never depend on which
// backend answered:
//   { results: [{ id, title, snippet, url|null, score|null, origin }], truncated }
//
// The connector response mapping below is an ASSUMPTION about common search-tool
// output (an array under results/documents/hits/items with title/snippet/url
// fields). It has been exercised only against a fixture. Verifying it against
// the real index's tool output is a live-acceptance item.

import { q, one } from './db.js';
import { connectorsFor, readConnector } from '../adapters/mcp-connectors.js';
import { badRequest, forbidden, notFound } from './errors.js';
import { enforceQuota, recordUsage } from './usage.js';
import { record } from './audit.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_RESULTS = 20;
const clip = (value, n) => (typeof value === 'string' ? value.slice(0, n) : null);

// -- consent ---------------------------------------------------------------

export async function recordConsent({ workspaceId, userId, connectorId, accountRef, description = null }) {
  if (!connectorsFor(workspaceId).some(c => c.id === connectorId)) throw notFound('No such connector');
  if (typeof accountRef !== 'string' || !accountRef.trim() || accountRef.length > 200 ||
      (description !== null && (typeof description !== 'string' || description.length > 500))) throw badRequest('Invalid consent record');
  const row = await one(
    `insert into platform.knowledge_sources(workspace_id,connector_id,account_ref,description,consented_by)
      values ($1,$2,$3,$4,$5)
      on conflict (workspace_id,connector_id,account_ref) where revoked_at is null do update set description = excluded.description
      returning id, connector_id, account_ref, description, consented_at`,
    [workspaceId, connectorId, accountRef.trim(), description, userId]);
  await record({ workspaceId, userId, action: 'knowledge.consent_recorded', detail: { sourceId: row.id, connectorId } });
  return row;
}

export async function revokeConsent({ workspaceId, userId, sourceId }) {
  if (!uuid.test(sourceId)) throw notFound('No such source');
  const row = await one(
    'update platform.knowledge_sources set revoked_at=now(), revoked_by=$3 where workspace_id=$1 and id=$2 and revoked_at is null returning id',
    [workspaceId, sourceId, userId]);
  if (!row) throw notFound('No active source by that ID');
  await record({ workspaceId, userId, action: 'knowledge.consent_revoked', detail: { sourceId } });
  return { revoked: sourceId };
}

export const listSources = workspaceId => q(
  `select id, connector_id, account_ref, description, consented_at, revoked_at from platform.knowledge_sources
    where workspace_id=$1 order by consented_at desc`, [workspaceId]);

// -- the retrieval contract ------------------------------------------------

function parseMcpPayload(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = result?.content?.find(part => part?.type === 'text')?.text;
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function normalizeRetrieval(raw, origin) {
  const list = Array.isArray(raw) ? raw
    : ['results', 'documents', 'hits', 'items', 'sources'].map(key => raw?.[key]).find(Array.isArray);
  if (!list) return { results: [], truncated: false, malformed: raw !== null && raw !== undefined };
  const results = list.slice(0, MAX_RESULTS).map((item, index) => {
    if (!item || typeof item !== 'object') return null;
    const title = clip(item.title ?? item.name ?? item.semantic_identifier ?? item.document_id, 200);
    const snippet = clip(item.snippet ?? item.content ?? item.blurb ?? item.text ?? item.summary, 2000);
    if (!title && !snippet) return null;
    const url = typeof (item.url ?? item.link) === 'string' && /^https?:\/\//i.test(item.url ?? item.link) ? (item.url ?? item.link).slice(0, 500) : null;
    const score = Number.isFinite(item.score) ? item.score : null;
    return { id: clip(String(item.id ?? item.document_id ?? `${origin}:${index}`), 200), title: title ?? '(untitled)', snippet, url, score, origin };
  }).filter(Boolean);
  return { results, truncated: list.length > MAX_RESULTS };
}

function cleanQuery(query, limit) {
  if (typeof query !== 'string' || !query.trim() || query.length > 500) throw badRequest('A query of 1 to 500 characters is required');
  const n = limit === undefined ? 5 : limit;
  if (!Number.isInteger(n) || n < 1 || n > MAX_RESULTS) throw badRequest(`limit must be an integer between 1 and ${MAX_RESULTS}`);
  return { query: query.trim(), limit: n };
}

// -- connector search (consent-gated) --------------------------------------

export async function searchConnector({ workspaceId, userId, connectorId, query, limit }) {
  const clean = cleanQuery(query, limit);
  const connector = connectorsFor(workspaceId).find(c => c.id === connectorId);
  if (!connector) throw notFound('No such connector');
  const tool = connector.readTools.find(t => t.capability === 'knowledge.search') ?? connector.readTools.find(t => t.capability.startsWith('knowledge.'));
  if (!tool) throw forbidden('This connector has no knowledge search capability');
  const consent = await one('select count(*)::int as n from platform.knowledge_sources where workspace_id=$1 and connector_id=$2 and revoked_at is null', [workspaceId, connectorId]);
  if (!consent.n) throw forbidden('No consented source exists for this connector; record consent for the account first');
  await enforceQuota({ workspaceId, meter: 'knowledge.queries' });
  const args = { [tool.queryArg ?? 'query']: clean.query, ...(tool.limitArg && { [tool.limitArg]: clean.limit }) };
  const raw = await readConnector({ workspaceId, connectorId, capability: tool.capability, args });
  const normalized = normalizeRetrieval(parseMcpPayload(raw), 'connector:' + connectorId);
  await recordUsage({ workspaceId, meter: 'knowledge.queries', quantity: 1, detail: { connectorId, results: normalized.results.length } });
  await record({ workspaceId, userId, action: 'knowledge.searched', detail: { connectorId, queryLength: clean.query.length, results: normalized.results.length } });
  return { ...normalized, results: normalized.results.slice(0, clean.limit) };
}

// -- memory ----------------------------------------------------------------

export async function remember({ workspaceId, userId, scope = 'workspace', title, content, tags = [], source = null }) {
  if (!['workspace', 'user'].includes(scope) || typeof title !== 'string' || !title.trim() || title.length > 200 ||
      typeof content !== 'string' || !content.trim() || content.length > 8000 ||
      !Array.isArray(tags) || tags.length > 10 || tags.some(t => typeof t !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(t)) ||
      (source !== null && (typeof source !== 'string' || source.length > 200))) throw badRequest('Invalid memory');
  const row = await one(
    `insert into platform.memories(workspace_id,owner_user_id,scope,title,content,tags,source) values ($1,$2,$3,$4,$5,$6,$7)
      returning id, scope, title, tags, created_at`,
    [workspaceId, scope === 'user' ? userId : null, scope, title.trim(), content, [...new Set(tags)], source]);
  return row;
}

// Workspace memories are visible to every member; a personal memory only to its owner.
export async function recall({ workspaceId, userId, query, limit, tag = null }) {
  const clean = cleanQuery(query, limit);
  const rows = await q(
    `select id, title, content, tags, scope, ts_rank(search, q) as score
       from platform.memories, websearch_to_tsquery('simple', $3) q
      where workspace_id = $1 and (scope = 'workspace' or owner_user_id = $2) and search @@ q
        and ($5::text is null or $5 = any(tags))
      order by score desc, created_at desc limit $4`,
    [workspaceId, userId, clean.query, clean.limit, tag]);
  return normalizeRetrieval({ results: rows.map(r => ({ id: r.id, title: r.title, snippet: r.content.slice(0, 400), score: r.score, tags: r.tags })) }, 'memory');
}

export async function forget({ workspaceId, userId, role, memoryId }) {
  if (!uuid.test(memoryId)) throw notFound('No such memory');
  const row = await one(
    `delete from platform.memories where workspace_id=$1 and id=$2
        and (owner_user_id = $3 or ($4 and scope = 'workspace')) returning id`,
    [workspaceId, memoryId, userId, ['owner', 'admin'].includes(role)]);
  if (!row) throw notFound('No such memory');
  return { forgotten: memoryId };
}

// One call across both sources, each labelled by origin. A connector failure or a
// missing consent does not hide memory results; it is reported alongside them.
export async function searchAll({ workspaceId, userId, query, limit, connectorId = null }) {
  const clean = cleanQuery(query, limit);
  const memory = await recall({ workspaceId, userId, query: clean.query, limit: clean.limit });
  const out = { results: [...memory.results], truncated: memory.truncated, sources: { memory: { ok: true } } };
  if (connectorId) {
    try {
      const external = await searchConnector({ workspaceId, userId, connectorId, query: clean.query, limit: clean.limit });
      out.results.push(...external.results);
      out.sources['connector:' + connectorId] = { ok: true };
    } catch (error) {
      out.sources['connector:' + connectorId] = { ok: false, code: error.code ?? 'failed' };
    }
  }
  return out;
}
