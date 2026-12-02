// Prometheus text metrics. Counters live in process; gauges are read from the
// database on scrape. The endpoint exists only when NEXTGENT_METRICS_TOKEN is
// set, and requires it as a bearer token.

import { timingSafeEqual, createHash } from 'node:crypto';
import { q } from './db.js';
import { config } from './config.js';

const requests = new Map();
export function countRequest(method, status) {
  const key = `${method} ${Math.floor(status / 100)}xx`;
  requests.set(key, (requests.get(key) ?? 0) + 1);
}
export const resetCounters = () => requests.clear();

const digest = value => createHash('sha256').update(value).digest();
export function metricsAuthorized(header) {
  const expected = process.env.NEXTGENT_METRICS_TOKEN;
  if (!expected) return null; // endpoint disabled
  const match = /^Bearer (.+)$/i.exec(header ?? '');
  return Boolean(match) && timingSafeEqual(digest(match[1]), digest(expected));
}

export async function renderMetrics() {
  const lines = [];
  const gauge = (name, help, rows) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of rows) lines.push(`${name}${labels} ${value}`);
  };
  lines.push('# HELP nextgent_http_requests_total HTTP requests since process start', '# TYPE nextgent_http_requests_total counter');
  for (const [key, value] of requests) {
    const [method, cls] = key.split(' ');
    lines.push(`nextgent_http_requests_total{method="${method}",status="${cls}"} ${value}`);
  }
  gauge('nextgent_build_info', 'Platform version', [[`{version="${config.version}"}`, 1]]);
  const tasks = await q('select state, count(*)::int as n from platform.tasks group by state');
  gauge('nextgent_tasks', 'Tasks by state', tasks.map(r => [`{state="${r.state}"}`, r.n]));
  const [oldest] = await q(
    `select coalesce(extract(epoch from now() - min(run_at)),0)::int as age from platform.tasks where state = 'queued' and run_at <= now()`);
  gauge('nextgent_oldest_due_task_age_seconds', 'Age of the oldest queued task that is due', [['', oldest.age]]);
  const events = await q('select state, count(*)::int as n from platform.event_deliveries group by state');
  gauge('nextgent_event_deliveries', 'Event deliveries by state', events.map(r => [`{state="${r.state}"}`, r.n]));
  const [devices] = await q('select count(*) filter (where revoked_at is null)::int as active, count(*) filter (where revoked_at is not null)::int as revoked from platform.devices');
  gauge('nextgent_devices', 'Devices by status', [['{status="active"}', devices.active], ['{status="revoked"}', devices.revoked]]);
  const [usage] = await q(`select count(*)::int as n from platform.usage_events where at > now() - interval '1 hour'`);
  gauge('nextgent_usage_events_last_hour', 'Usage ledger rows written in the last hour', [['', usage.n]]);
  return lines.join('\n') + '\n';
}
