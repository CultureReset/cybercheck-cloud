import { Router } from 'express';
import { authenticateDevice } from '../../devices.js';
import { pull, push, redeemPairingCode } from '../../sync.js';
import { rateLimit } from '../rate-limit.js';

export const router = Router();
export const pairing = Router();

// Possession of a one-time code is the credential, so guesses are slowed down.
pairing.post('/', rateLimit({ limit: 20, windowMs: 60_000 }), async (req, res) => {
  res.status(201).json(await redeemPairingCode({ code: req.body?.code, publicKey: req.body?.publicKey }));
});

router.get('/pull', async (req, res) => {
  const device = await authenticateDevice(req.get('authorization'), 'device');
  res.json(await pull({ workspaceId: device.workspace_id, since: req.query.since ?? 0, limit: req.query.limit }));
});

router.post('/push', async (req, res) => {
  const device = await authenticateDevice(req.get('authorization'), 'device');
  res.json(await push({ device, ops: req.body?.ops }));
});
