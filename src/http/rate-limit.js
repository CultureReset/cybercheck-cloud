// A small fixed-window limiter for unauthenticated endpoints, keyed by client
// address. In-process only: behind several replicas the effective limit
// multiplies, which is acceptable for a brute-force speed bump and is not a quota.
import { PlatformError } from '../errors.js';

export function rateLimit({ limit, windowMs }) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs).unref();
  return (req, _res, next) => {
    const now = Date.now();
    const key = req.ip ?? 'unknown';
    const entry = hits.get(key);
    if (!entry || entry.reset <= now) { hits.set(key, { count: 1, reset: now + windowMs }); return next(); }
    if (++entry.count > limit) return next(new PlatformError(429, 'rate_limited', 'Too many attempts; try again shortly'));
    next();
  };
}
