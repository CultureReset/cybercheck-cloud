#!/usr/bin/env node
// Re-encrypts stored secrets under the active NEXTGENT_SECRET_KEY.
// Put the new key in NEXTGENT_SECRET_KEY and the old one(s) in
// NEXTGENT_SECRET_KEY_PREVIOUS (comma separated), run this, then remove the
// previous key once the output reports zero remaining rows.
import { connect, close } from '../src/db.js';
import { rotateSecrets } from '../src/secrets.js';

await connect();
try {
  const result = await rotateSecrets();
  console.log(`rotated ${result.rotated} secret(s) to key ${result.keyId}`);
} finally {
  await close();
}
