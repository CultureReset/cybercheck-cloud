// The platform HTTP surface.
//
//   /v1/auth        humans signing in
//   /v1/catalog     what apps exist
//   /v1/workspaces  what one workspace has installed
//   /v1/oauth       apps trading a handoff code for a scoped token
//   /v1/app         what an app may do with that token
//   /public         published surfaces for a workspace's customer-facing page
//   /sdk            the client libraries: app.js for apps, host.js for hosts
//
// There are no pages here. The platform renders nothing — it answers, and the
// dashboard embedding it draws. A store that ships its own website is a second
// place for a customer to log in and a second thing to restyle.

import path from 'node:path';
import express from 'express';
import { connect, q } from '../db.js';
import { ensureStore } from '../catalog.js';
import { signingKey } from '../tokens.js';
import { workTasks } from '../task-worker.js';
import { deliverPending } from '../events.js';
import { PlatformError } from '../errors.js';
import { SESSION_COOKIE } from './auth.js';
import { config, ROOT } from '../config.js';
import { countRequest, metricsAuthorized, renderMetrics } from '../metrics.js';

import { router as auth } from './routes/auth.js';
import { router as catalog } from './routes/catalog.js';
import { router as workspace } from './routes/workspace.js';
import { router as oauth } from './routes/oauth.js';
import { router as appApi } from './routes/app.js';
import { router as devices, mcp } from './routes/devices.js';
import { router as publicApi } from './routes/public.js';
import { router as sync, pairing } from './routes/sync.js';
import { router as executor } from './routes/executor.js';
import { router as business } from './routes/business.js';

export function createServer() {
  const app = express();
  app.disable('x-powered-by');
  // Behind Cloudflare or another proxy, set NEXTGENT_TRUST_PROXY to the number of
  // proxy hops so req.ip (used by rate limiting) is the real client.
  if (process.env.NEXTGENT_TRUST_PROXY) app.set('trust proxy', Number(process.env.NEXTGENT_TRUST_PROXY) || false);
  app.use((req, res, next) => {
    res.on('finish', () => countRequest(req.method, res.statusCode));
    next();
  });
  // The billing webhook is signed over the exact bytes received, so keep them.
  app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.originalUrl === '/v1/billing/webhook') req.rawBody = buf; } }));

  app.use((req, res, next) => {
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const usesCookie = (req.get('cookie') ?? '').split(';').some(cookie => cookie.trim().startsWith(SESSION_COOKIE + '='));
    const hasBearer = /^Bearer /i.test(req.get('authorization') ?? '');
    if (mutating && usesCookie && !hasBearer && req.path.startsWith('/v1/')) {
      const origin = req.get('origin');
      const allowed = [new URL(config.platformUrl).origin, ...config.dashboardOrigins];
      const sameOriginRequest = req.get('sec-fetch-site') === 'same-origin' && (!origin || origin === 'null');
      if (!sameOriginRequest && (!origin || !allowed.includes(origin))) {
        return res.status(403).json({ error: { code: 'origin_forbidden', message: 'This origin cannot change the workspace session' } });
      }
    }
    next();
  });

  // Carries the version so a developer's tooling can pin a compatibility range
  // without being told what to pin it to.
  // A dashboard embedding the store runs on its own origin and authenticates
  // with a bearer token, never a cookie — so credentials are deliberately not
  // allowed here, and an origin that is not on the list gets no CORS headers
  // at all rather than a partial set that half works.
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && config.dashboardOrigins.includes(origin.replace(/\/$/, ''))) {
      res.set('access-control-allow-origin', origin);
      res.set('access-control-allow-headers', 'authorization, content-type');
      res.set('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.set('access-control-max-age', '600');
      res.set('vary', 'origin');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    next();
  });

  app.get('/health', async (_req, res) => {
    try {
      await q('select 1');
      res.json({ ok: true, version: config.version });
    } catch {
      res.status(503).json({ ok: false, version: config.version });
    }
  });

  // Readiness: the database answers and the migrations the code expects are applied.
  app.get('/ready', async (_req, res) => {
    try {
      const [{ n }] = await q('select count(*)::int as n from public.schema_migrations');
      res.json({ ok: true, migrations: n });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // Disabled (404) unless NEXTGENT_METRICS_TOKEN is set.
  app.get('/metrics', async (req, res, next) => {
    try {
      const allowed = metricsAuthorized(req.get('authorization'));
      if (allowed === null) return res.status(404).json({ error: { code: 'not_found', message: 'No such route' } });
      if (!allowed) return res.status(401).json({ error: { code: 'unauthorized', message: 'Metrics token required' } });
      res.set('content-type', 'text/plain; version=0.0.4').send(await renderMetrics());
    } catch (e) { next(e); }
  });

  app.use('/v1/auth', auth);
  app.use('/v1/devices', devices);
  app.use('/v1/sync', sync);
  app.use('/v1/pair', pairing);
  app.use('/v1/executor', executor);
  app.use('/v1', business);
  app.all('/mcp', mcp);
  app.use('/v1/catalog', catalog);
  app.use('/v1/workspaces', workspace);
  app.use('/v1/oauth', oauth);
  app.use('/v1/app', appApi);
  app.use('/public', publicApi);
  app.use('/node', express.static(path.join(ROOT, 'shell'), {
    setHeaders: res => {
      res.set('referrer-policy', 'no-referrer');
      res.set('x-content-type-options', 'nosniff');
    },
  }));

  // The SDK, served by the platform and versioned with it. Apps load app.js;
  // whatever dashboard is embedding the store loads host.js. Both come from
  // here so the origin check that the whole security model rests on has one
  // implementation, not one per front end.
  app.use('/sdk', express.static(path.join(ROOT, 'sdk'), {
    setHeaders: res => res.set('access-control-allow-origin', '*'),
  }));

  app.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: 'No such route' } }));

  app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      const status = error.type === 'entity.too.large' ? 413 : 400;
      return res.status(status).json({ error: { code: 'invalid_body', message: status === 413 ? 'Request body is too large' : 'Request body must contain valid JSON' } });
    }
    if (error instanceof PlatformError) {
      return res.status(error.status).json({
        error: { code: error.code, message: error.message, detail: error.detail },
      });
    }
    // An unexpected error is a bug, not a message for the caller. It goes to the
    // log in full and to the client as five words.
    console.error(`[${req.method} ${req.originalUrl}]`, error);
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong' } });
  });

  return app;
}

export async function start({ port = config.port, host = config.host } = {}) {
  await connect();
  await signingKey();
  await ensureStore({ ...config.defaultStore, kind: 'local' });

  const app = createServer();
  const server = app.listen(port, host, () => console.log(`platform listening on ${config.platformUrl}`));

  // Delivery is a loop, not a request. An app that is down delays its own
  // events and nobody else's.
  let working = false;
  const timer = setInterval(async () => {
    if (working) return;
    working = true;
    try {
      await deliverPending({ limit: 10 });
      await workTasks({ limit: 10 });
    } catch {
      console.error('Background work failed');
    } finally {
      working = false;
    }
  }, config.eventDeliveryIntervalMs);
  timer.unref();
  server.once('close', () => clearInterval(timer));

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch(e => { console.error(e); process.exit(1); });
}
