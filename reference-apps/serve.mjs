import express from 'express';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';

const references = [
  { folder: 'notes', port: 4301 },
  { folder: 'calendar', port: 4302 },
  { folder: 'crm', port: 4303 },
];

export async function startReferences({ host = '127.0.0.1', ports = {} } = {}) {
  const servers = [];
  const manifests = [];
  try {
    for (const { folder, port } of references) {
      const manifest = JSON.parse(await readFile(new URL(`./${folder}/manifest.json`, import.meta.url)));
      const app = express();
      app.disable('x-powered-by');
      app.use((_req, res, next) => {
        res.set('referrer-policy', 'no-referrer');
        res.set('x-content-type-options', 'nosniff');
        next();
      });
      app.get('/manifest.json', (_req, res) => res.json(manifest));
      app.get('/settings.js', (_req, res) => res.type('js').send(
        `export const app = ${JSON.stringify(folder)};\nexport const platform = ${JSON.stringify(config.platformUrl)};`
      ));
      app.use(express.static(fileURLToPath(new URL('./shared/', import.meta.url))));
      const server = app.listen(ports[folder] ?? port, host);
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const origin = new URL(config.platformUrl);
      origin.port = String(server.address().port);
      const runtime = { ...manifest.runtime, url: origin.origin };
      manifests.push({ ...manifest, runtime });
    }
    return { servers, manifests };
  } catch (error) {
    servers.forEach(server => server.close());
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { manifests } = await startReferences({ host: process.env.REFERENCE_BIND_HOST ?? '127.0.0.1' });
  for (const app of manifests) console.log(`${app.name}  ${app.runtime.url}/manifest.json`);
}
