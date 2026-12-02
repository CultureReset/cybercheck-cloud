import { Router } from 'express';
import { authenticateDevice } from '../../devices.js';
import { leaseNext, submitReceipt } from '../../physical.js';

export const router = Router();

router.get('/next', async (req, res) => {
  const device = await authenticateDevice(req.get('authorization'), 'executor');
  res.json(await leaseNext(device));
});

router.post('/actions/:actionId/receipt', async (req, res) => {
  const device = await authenticateDevice(req.get('authorization'), 'executor');
  res.status(201).json(await submitReceipt({ device, actionId: req.params.actionId, body: req.body }));
});
