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
    return { issuer: entry.issuer, subject: payload.sub };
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
  const { issuer, subject } = await verifyExternal(providerId, token);
  const user = await one(
    `select u.id,u.name,u.email from platform.external_identities e join platform.users u on u.id=e.user_id
      where e.issuer=$1 and e.subject=$2 and u.status='active'`, [issuer,subject]
  );
  if (!user) throw unauthorized('Link this external identity to your platform account first');
  return { user, session: await createSession(user.id) };
}

export async function unlinkIdentity({ providerId, userId }) {
  const entry = provider(providerId);
  await q('delete from platform.external_identities where user_id=$1 and issuer=$2', [userId,entry.issuer]);
  return { unlinked: providerId };
}
