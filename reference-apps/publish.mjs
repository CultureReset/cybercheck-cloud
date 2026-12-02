import { readFile } from 'node:fs/promises';
import { publish, versionFor, ensureStore } from '../src/catalog.js';
import { config } from '../src/config.js';
import { close, connect } from '../src/db.js';
import { contentHash } from '../src/manifest.js';

await connect();
try {
  await ensureStore(config.defaultStore);
  for (const [app, port] of [['notes', 4301], ['calendar', 4302], ['crm', 4303]]) {
    const manifest = JSON.parse(await readFile(new URL(`./${app}/manifest.json`, import.meta.url)));
    const url = new URL(config.platformUrl);
    url.port = String(port);
    manifest.runtime.url = url.origin;
    const current = await versionFor(manifest.id).catch(error => {
      if (error.status !== 404) throw error;
      return null;
    });
    if (current?.version === manifest.version) {
      if (contentHash(current.manifest) !== contentHash(manifest)) {
        throw new Error(`${manifest.id}@${manifest.version} exists with a different manifest`);
      }
      continue;
    }
    await publish({ manifest });
    console.log(`Published ${manifest.id}@${manifest.version}`);
  }
} finally {
  await close();
}
