import { z } from 'zod';
import { badRequest } from './errors.js';

const inputSchemas = {
  notification: z.object({ title: z.string().min(1).max(150), body: z.string().max(4000) }).strict(),
  agent_read: z.object({ deviceId: z.string().uuid(), capability: z.string().min(1).max(64) }).strict(),
  runtime: z.object({
    runtimeId: z.string().min(1).max(64),
    title: z.string().min(1).max(150),
    prompt: z.string().min(1).max(12_000),
  }).strict(),
  message: z.object({
    channelId: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
    to: z.string().min(1).max(500),
    subject: z.string().max(200).optional(),
    body: z.string().min(1).max(20_000),
  }).strict(),
  physical_action: z.object({
    deviceId: z.string().uuid(),
    action: z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/).max(64),
    params: z.record(z.string().max(64), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()])).refine(v => Object.keys(v).length <= 20),
    title: z.string().min(1).max(150),
  }).strict(),
};
export function validateTask(kind, input) {
  const schema = inputSchemas[kind];
  const result = schema?.safeParse(input);
  if (!result?.success) throw badRequest('Task input does not match its operation');
  return result.data;
}
