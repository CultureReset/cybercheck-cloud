// Calendar feeds: read-only iCalendar (RFC 5545) subscriptions over an app's own
// timestamp-bearing table, addressed by a secret, revocable token (the way calendar
// clients subscribe). Provider-to-provider two-way sync (Google, Microsoft) needs
// OAuth with those providers and is a live-acceptance item.

import { randomToken, hash } from './tokens.js';
import { one, q } from './db.js';
import { badRequest, notFound } from './errors.js';
import { record } from './audit.js';

const ident = /^[a-z][a-z0-9_]{0,39}$/;

export async function createFeed({ workspaceId, userId, label, namespace, table, summary, start, end = null, description = null }) {
  if (typeof label !== 'string' || !label.trim() || label.length > 80) throw badRequest('A feed needs a label');
  for (const value of [namespace, table, summary, start]) if (!ident.test(value ?? '')) throw badRequest('Invalid feed mapping');
  for (const value of [end, description]) if (value !== null && !ident.test(value)) throw badRequest('Invalid feed mapping');
  const meta = await one(
    `select p.columns from platform.provisioned_tables p
       join platform.apps a on a.id = p.app_row_id
       join platform.installations i on i.app_row_id = a.id and i.workspace_id = $1 and i.status = 'installed'
      where p.namespace = $2 and p.logical_name = $3`, [workspaceId, namespace, table]);
  if (!meta) throw notFound('No installed app table by that name in this workspace');
  const type = column => meta.columns[column]?.type;
  if (!['text'].includes(type(summary)) || !['timestamp', 'date'].includes(type(start)) ||
      (end !== null && !['timestamp', 'date'].includes(type(end))) || (description !== null && type(description) !== 'text')) {
    throw badRequest('Mapped columns must exist with compatible types (summary/description text, start/end timestamp or date)');
  }
  const token = 'ngc_' + randomToken();
  const row = await one(
    `insert into platform.calendar_feeds(workspace_id,created_by,token_hash,label,namespace,table_name,mapping) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [workspaceId, userId, hash(token), label.trim(), namespace, table, JSON.stringify({ summary, start, end, description, startType: type(start) })]);
  await record({ workspaceId, userId, action: 'calendar.feed_created', detail: { feedId: row.id } });
  return { id: row.id, token, path: `/v1/calendar/${token}.ics` };
}

export const listFeeds = workspaceId => q(
  'select id, label, namespace, table_name, created_at, revoked_at from platform.calendar_feeds where workspace_id=$1 order by created_at desc', [workspaceId]);

export async function revokeFeed({ workspaceId, userId, feedId }) {
  if (!/^[a-f0-9-]{36}$/i.test(String(feedId))) throw notFound('No active feed by that ID');
  const row = await one('update platform.calendar_feeds set revoked_at=now() where workspace_id=$1 and id=$2 and revoked_at is null returning id', [workspaceId, feedId]);
  if (!row) throw notFound('No active feed by that ID');
  await record({ workspaceId, userId, action: 'calendar.feed_revoked', detail: { feedId } });
  return { revoked: feedId };
}

const escapeText = value => String(value ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
// RFC 5545 section 3.1: lines are at most 75 octets, continued with CRLF + space.
export function fold(line) {
  const out = []; let current = '', size = 0;
  for (const char of line) {
    const n = Buffer.byteLength(char);
    if (size + n > (out.length ? 74 : 75)) { out.push(current); current = ''; size = 0; }
    current += char; size += n;
  }
  out.push(current);
  return out.join('\r\n ');
}
const stamp = value => new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const dateOnly = value => new Date(value).toISOString().slice(0, 10).replace(/-/g, '');

export async function renderFeed(token) {
  if (!/^ngc_[A-Za-z0-9_-]{20,100}$/.test(token ?? '')) throw notFound('No such feed');
  const feed = await one('select * from platform.calendar_feeds where token_hash=$1 and revoked_at is null', [hash(token)]);
  if (!feed) throw notFound('No such feed');
  const meta = await one('select physical_name from platform.provisioned_tables where namespace=$1 and logical_name=$2', [feed.namespace, feed.table_name]);
  if (!meta || !/^[a-z][a-z0-9_]*$/.test(meta.physical_name)) throw notFound('No such feed');
  const m = feed.mapping;
  const cols = [m.summary, m.start, m.end, m.description].filter(Boolean).map(c => { if (!ident.test(c)) throw notFound('No such feed'); return `"${c}"`; });
  const rows = await q(`select id, ${[...new Set(cols)].join(', ')}, updated_at from appdata."${meta.physical_name}" where workspace_id=$1 and "${m.start}" is not null order by "${m.start}" limit 2000`, [feed.workspace_id]);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//NEXT GENT//Calendar feed//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${escapeText(feed.label)}`];
  for (const row of rows) {
    const allDay = m.startType === 'date';
    lines.push('BEGIN:VEVENT', `UID:${row.id}@nextgent`, `DTSTAMP:${stamp(row.updated_at)}`,
      allDay ? `DTSTART;VALUE=DATE:${dateOnly(row[m.start])}` : `DTSTART:${stamp(row[m.start])}`);
    if (m.end && row[m.end]) lines.push(allDay ? `DTEND;VALUE=DATE:${dateOnly(row[m.end])}` : `DTEND:${stamp(row[m.end])}`);
    lines.push(`SUMMARY:${escapeText(row[m.summary])}`);
    if (m.description && row[m.description]) lines.push(`DESCRIPTION:${escapeText(row[m.description])}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
