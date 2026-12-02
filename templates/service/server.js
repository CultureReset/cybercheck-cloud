// A service app: no UI, called back by the platform with a token minted for
// this installation. Run it anywhere the platform can reach, then publish with
// `cc publish --url https://where-it-runs`.
import express from 'express';

const platform = () => process.env.PLATFORM_URL ?? 'http://localhost:4310';
const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true }));

const bearer = req => /^Bearer (.+)$/i.exec(req.get('authorization') ?? '')?.[1] ?? null;

async function record(token, kind, body) {
  const response = await fetch(platform() + '/v1/app/data/log', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ kind, body }),
  });
  if (!response.ok) throw new Error('platform rejected the write: ' + response.status);
}

app.post('/capabilities/echo', async (req, res, next) => {
  try {
    const token = bearer(req);
    if (!token) return res.status(401).json({ error: 'no token' });
    await record(token, 'echo', JSON.stringify(req.body ?? {}));
    res.json({ echoed: req.body ?? {} });
  } catch (error) { next(error); }
});

app.post('/events/ping', async (req, res, next) => {
  try {
    const token = bearer(req);
    if (!token) return res.status(401).json({ error: 'no token' });
    await record(token, 'ping', JSON.stringify(req.body?.payload ?? null));
    res.json({ handled: true });
  } catch (error) { next(error); }
});

app.listen(Number(process.env.PORT ?? 4310), process.env.BIND_HOST ?? '127.0.0.1');
