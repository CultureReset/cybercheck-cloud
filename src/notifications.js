import { q, one } from './db.js';
import { notFound } from './errors.js';

export function notificationsFor(workspaceId, userId) {
  return q(
    `select n.id,n.title,n.body,n.created_at,n.installation_id,r.read_at
      from platform.notifications n
      left join platform.notification_reads r on r.notification_id = n.id and r.user_id = $2
      where n.workspace_id = $1 order by n.created_at desc limit 100`, [workspaceId, userId]
  );
}

export async function readNotification(workspaceId, userId, notificationId) {
  const row = await one(
    `insert into platform.notification_reads(notification_id,user_id)
      select id,$2 from platform.notifications where id = $3 and workspace_id = $1
      on conflict(notification_id,user_id) do update set read_at = now() returning read_at`,
    [workspaceId, userId, notificationId]
  );
  if (!row) throw notFound('No such notification');
  return row;
}
