// Signed releases.
//
// A publisher registers an Ed25519 public key with the platform operator. A
// release is the statement "this app id, this version, this content hash",
// signed with the matching private key. The platform verifies the statement
// when the version is published, so a catalog entry is attributable to the
// key holder and cannot be altered afterwards without the stored hash changing.
//
// Set NEXTGENT_REQUIRE_SIGNED_RELEASES=true to refuse unsigned publishing.

import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { q, one } from './db.js';
import { badRequest, forbidden } from './errors.js';

export const requiresSignedReleases = () => process.env.NEXTGENT_REQUIRE_SIGNED_RELEASES === 'true';

export const releaseStatement = ({ appId, version, contentHash }) =>
  Buffer.from(`nextgent-release-v1\n${appId}\n${version}\n${contentHash}`);

const keyIdOf = publicKey => createHash('sha256')
  .update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

export function generatePublisherKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId: keyIdOf(publicKey),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export const signRelease = (privatePem, fields) =>
  sign(null, releaseStatement(fields), privatePem).toString('base64');

export async function registerPublisherKey({ publisher, publicPem }) {
  let key;
  try { key = createPublicKey(publicPem); } catch { throw badRequest('Not a PEM public key'); }
  if (key.asymmetricKeyType !== 'ed25519') throw badRequest('Release keys must be Ed25519');
  const keyId = keyIdOf(key);
  await q(
    `insert into platform.publisher_keys(publisher,key_id,public_pem) values($1,$2,$3)
      on conflict (publisher,key_id) do nothing`,
    [publisher, keyId, key.export({ type: 'spki', format: 'pem' })]
  );
  return { publisher, keyId };
}

export async function revokePublisherKey({ publisher, keyId }) {
  const row = await one(
    'update platform.publisher_keys set revoked_at = now() where publisher=$1 and key_id=$2 and revoked_at is null returning key_id',
    [publisher, keyId]
  );
  return { revoked: Boolean(row) };
}

// Returns the key id when the signature is valid for this publisher, null when
// no signature was supplied and none is required, and throws otherwise. A
// supplied signature that does not verify is rejected even when signing is optional.
export async function verifyRelease({ publisher, appId, version, contentHash, signature }) {
  if (!signature) {
    if (requiresSignedReleases()) throw forbidden('This platform accepts only signed releases');
    return null;
  }
  if (typeof signature.keyId !== 'string' || typeof signature.value !== 'string' || signature.value.length > 200) {
    throw badRequest('A signature needs keyId and value');
  }
  const row = await one(
    'select public_pem from platform.publisher_keys where publisher=$1 and key_id=$2 and revoked_at is null',
    [publisher, signature.keyId]
  );
  const valid = row && verify(null, releaseStatement({ appId, version, contentHash }),
    createPublicKey(row.public_pem), Buffer.from(signature.value, 'base64'));
  if (!valid) throw forbidden('The release signature is not valid for this publisher');
  return signature.keyId;
}
