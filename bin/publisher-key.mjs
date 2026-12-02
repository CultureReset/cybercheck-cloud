#!/usr/bin/env node
// Operator tool for release-signing keys.
//   node bin/publisher-key.mjs register PUBLISHER public.pem
//   node bin/publisher-key.mjs revoke PUBLISHER KEY_ID
// Developers generate and use keys with `cc keygen` and `cc publish --sign-key`.
import fs from 'node:fs';
import { connect, close } from '../src/db.js';
import { registerPublisherKey, revokePublisherKey } from '../src/release-signing.js';

const [command, publisher, arg] = process.argv.slice(2);
await connect();
try {
  if (command === 'register') console.log(JSON.stringify(await registerPublisherKey({ publisher, publicPem: fs.readFileSync(arg, 'utf8') })));
  else if (command === 'revoke') console.log(JSON.stringify(await revokePublisherKey({ publisher, keyId: arg })));
  else { console.error('usage: publisher-key.mjs register|revoke PUBLISHER PEM_FILE|KEY_ID'); process.exitCode = 2; }
} finally { await close(); }
