import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { one, q } from './db.js';
import { badRequest, conflict, unauthorized } from './errors.js';
import { createSession } from './identity.js';

const configured = z.array(z.object({
  id: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  issuer: z.string().url(),
  audience: z.string().min(1).max(200),
  jwksUrl: z.string().url(),
  // Dot path to the claim naming the tenant in this issuer's tokens, e.g. app_metadata.business_id.
  tenantClaim: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*){0,3}$/).optional(),
}).strict()).max(20);
const keySets = new Map();
const allowedUrl = value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname));
};
function provider(id) {
  const entries = configured.parse(JSON.parse(process.env.NEXTGENT_IDENTITY_PROVIDERS ?? '[]'));
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('Duplicate identity provider');
  for (const entry of entries) {
    if (!allowedUrl(entry.issuer) || !allowedUrl(entry.jwksUrl)) throw new Error('Invalid identity provider URL');
  }
  const entry = entries.find(entry => entry.id === id);
  if (!entry) throw badRequest('Unknown identity provider');
  return entry;
}

async function verifyExternal(providerId, token) {
  const entry = provider(providerId);
  if (typeof token !== 'string' || token.length > 16000) throw unauthorized('External token is invalid');
  let keys = keySets.get(entry.jwksUrl);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(entry.jwksUrl), { timeoutDuration: 5000 });
    keySets.set(entry.jwksUrl, keys);
  }
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: entry.issuer, audience: entry.audience, algorithms: ['RS256','ES256','EdDSA'],
      requiredClaims: ['sub','exp','iat'], clockTolerance: 5,
    });
    if (!payload.sub || payload.sub.length > 500) throw new Error('Invalid subject');
    let tenant = null;
    if (entry.tenantClaim) {
      const value = entry.tenantClaim.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), payload);
      if (typeof value === 'string' && value && value.length <= 200) tenant = value;
      else if (typeof value === 'number' && Number.isSafeInteger(value)) tenant = String(value);
    }
    return { issuer: entry.issuer, subject: payload.sub, tenant };
  } catch {
    throw unauthorized('External token is invalid');
  }
}

export async function linkIdentity({ providerId, token, userId }) {
  const { issuer, subject } = await verifyExternal(providerId, token);
  const row = await one(
    `insert into platform.external_identities(issuer,subject,user_id) values ($1,$2,$3)
      on conflict do nothing returning issuer,linked_at`, [issuer,subject,userId]
  );
  if (!row) throw conflict('This identity or provider is already linked');
  return { linked: providerId };
}

export async function exchangeIdentity({ providerId, token }) {
  const { issuer, subject, tenant } = await verifyExternal(providerId, token);
  const user = await one(
    `select u.id,u.name,u.email from platform.external_identities e join platform.users u on u.id=e.user_id
      where e.issuer=$1 and e.subject=$2 and u.status='active'`, [issuer,subject]
  );
  if (!user) throw unauthorized('Link this external identity to your platform account first');
  // The workspace is named only when the mapped tenant's workspace is one this user belongs to,
  // so a token cannot be used to discover which workspace serves another tenant.
  let workspace = null;
  if (tenant) {
    workspace = await one(
      `select w.id, w.name from platform.external_tenants t
         join platform.workspaces w on w.id = t.workspace_id and w.status = 'active'
         join platform.org_members m on m.organization_id = w.organization_id and m.user_id = $3
        where t.issuer = $1 and t.tenant_ref = $2`, [issuer, tenant, user.id]);
  }
  return { user, session: await createSession(user.id), tenant: tenant ? { ref: tenant, workspace } : null };
}

export async function unlinkIdentity({ providerId, userId }) {
  const entry = provider(providerId);
  await q('delete from platform.external_identities where user_id=$1 and issuer=$2', [userId,entry.issuer]);
  return { unlinked: providerId };
}

// Maps the tenant in a verified token to a workspace. The caller must be an
// administrator of the workspace and hold an external identity that is already
// linked to their platform account, so only someone who controls both ends can create the mapping.
export async function mapTenant({ providerId, token, userId, workspaceId }) {
  const { issuer, subject, tenant } = await verifyExternal(providerId, token);
  if (!tenant) throw badRequest('This provider has no tenant claim configured, or the token carries none');
  const linked = await one('select 1 from platform.external_identities where issuer=$1 and subject=$2 and user_id=$3', [issuer, subject, userId]);
  if (!linked) throw unauthorized('The external identity must be linked to your account first');
  const existing = await one('select workspace_id from platform.external_tenants where issuer=$1 and tenant_ref=$2', [issuer, tenant]);
  if (existing && existing.workspace_id !== workspaceId) throw conflict('This tenant is already mapped to another workspace');
  const row = await one(
    `insert into platform.external_tenants(issuer,tenant_ref,workspace_id,linked_by) values ($1,$2,$3,$4)
      on conflict (issuer,tenant_ref) do update set linked_by = excluded.linked_by
      returning tenant_ref, linked_at`, [issuer, tenant, workspaceId, userId]).catch(error => {
    if (error.code === '23505') throw conflict('This workspace is already mapped to a different tenant for this provider');
    throw error;
  });
  return { providerId, tenant: row.tenant_ref, workspaceId };
}

export async function unmapTenant({ providerId, workspaceId }) {
  const entry = provider(providerId);
  await q('delete from platform.external_tenants where issuer=$1 and workspace_id=$2', [entry.issuer, workspaceId]);
  return { unmapped: providerId };
}

export async function tenantsFor(workspaceId) {
  return q('select issuer, tenant_ref, linked_at from platform.external_tenants where workspace_id=$1 order by linked_at', [workspaceId]);
}
