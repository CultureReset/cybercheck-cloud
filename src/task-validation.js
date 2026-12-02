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
};
export function validateTask(kind, input) {
  const schema = inputSchemas[kind];
  const result = schema?.safeParse(input);
  if (!result?.success) throw badRequest('Task input does not match its operation');
  return result.data;
}
