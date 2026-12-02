import { listFiles, putFile, getFile, sendFile } from '../../files.js';
import { submitTask, cancelTask } from '../../task-queue.js';
import { validateTask } from '../../task-validation.js';
// Everything an app can do, and nothing else.
//
// This router is the entire attack surface an app is given. Every route below
// either touches the app's own namespace — which needs no permission, because
// it is the app's — or is gated on a permission the owner granted by name.

import { Router } from 'express';
import * as appdata from '../../appdata.js';
import * as contacts from '../../contacts.js';
import * as events from '../../events.js';
import * as capabilities from '../../capabilities.js';
import * as identity from '../../identity.js';
import { one } from '../../db.js';
import { requireApp, requireScope } from '../auth.js';
import { badRequest, notFound } from '../../errors.js';

export const router = Router();

// Apps call from their own origin in an iframe, so every response here is
// cross-origin. Credentials are never allowed: the bearer token is the only
// thing that authenticates, and cookies must not ride along.
router.use((req, res, next) => {
  res.set('access-control-allow-origin', req.get('origin') ?? '*');
  res.set('access-control-allow-headers', 'authorization, content-type');
  res.set('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.set('vary', 'origin');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

router.use(requireApp);

router.get('/context', async (req, res, next) => {
  try {
    const installation = await one(
      `select i.settings, w.slug, w.name from platform.installations i
         join platform.workspaces w on w.id = i.workspace_id where i.id = $1`,
      [req.app_ctx.installationId]
    );
    res.json({
      appId: req.app_ctx.appId,
      installationId: req.app_ctx.installationId,
      surfaceId: req.app_ctx.surfaceId,
      workspace: { id: req.app_ctx.workspaceId, slug: installation.slug, name: installation.name },
      settings: installation.settings,
      scope: [...req.app_ctx.scope],
    });
  } catch (e) { next(e); }
});

router.get('/workspace', requireScope('workspace.profile.read'), async (req, res, next) => {
  try {
    const workspace = await one(
      `select w.id, w.slug, w.name, o.name as organization
         from platform.workspaces w join platform.organizations o on o.id = w.organization_id
        where w.id = $1`,
      [req.app_ctx.workspaceId]
    );
    res.json({ workspace });
  } catch (e) { next(e); }
});

router.get('/members', requireScope('workspace.members.read'), async (req, res, next) => {
  try {
    const members = await identity.membersOf(req.app_ctx.workspaceId);
    // An app that can see who is in a workspace does not thereby get their
    // email addresses.
    res.json({ members: members.map(({ id, name, role }) => ({ id, name, role })) });
  } catch (e) { next(e); }
});

// -- the app's own tables ---------------------------------------------------
// No permission gate. These rows exist because this app declared them.

function own(req, table) {
  if (!Object.hasOwn(req.app_ctx.tables, table)) throw notFound('No such table for the installed version');
  return {
    namespace: req.app_ctx.namespace,
    table,
    workspaceId: req.app_ctx.workspaceId,
    anonymous: req.app_ctx.anonymous,
    declaredColumns: Object.keys(req.app_ctx.tables[table].columns),
  };
}

router.get('/data/:table', async (req, res, next) => {
  try {
    const { limit, offset, order, ...where } = req.query;
    res.json({
      rows: await appdata.select({
        ...own(req, req.params.table),
        where, limit: limit ?? 100, offset: offset ?? 0, orderBy: order ?? 'created_at desc',
      }),
    });
  } catch (e) { next(e); }
});

router.post('/data/:table', async (req, res, next) => {
  try {
    res.status(201).json({
      row: await appdata.insert({
        ...own(req, req.params.table),
        installationId: req.app_ctx.installationId,
        values: req.body ?? {},
      }),
    });
  } catch (e) { next(e); }
});

router.patch('/data/:table/:id', async (req, res, next) => {
  try {
    res.json({ row: await appdata.update({ ...own(req, req.params.table), id: req.params.id, values: req.body ?? {} }) });
  } catch (e) { next(e); }
});

router.delete('/data/:table/:id', async (req, res, next) => {
  try {
    res.json(await appdata.remove({ ...own(req, req.params.table), id: req.params.id }));
  } catch (e) { next(e); }
});

// -- shared records ---------------------------------------------------------

router.get('/contacts', requireScope('contacts.read'), async (req, res, next) => {
  try {
    res.json({
      contacts: await contacts.list({
        workspaceId: req.app_ctx.workspaceId,
        search: req.query.q ?? null, limit: req.query.limit, offset: req.query.offset,
      }),
    });
  } catch (e) { next(e); }
});

router.post('/contacts', requireScope('contacts.write'), async (req, res, next) => {
  try {
    res.status(201).json({
      contact: await contacts.upsert({
        workspaceId: req.app_ctx.workspaceId,
        installationId: req.app_ctx.installationId,
        contact: req.body ?? {},
      }),
    });
  } catch (e) { next(e); }
});

router.delete('/contacts/:id', requireScope('contacts.delete'), async (req, res, next) => {
  try {
    res.json(await contacts.remove({ workspaceId: req.app_ctx.workspaceId, id: req.params.id }));
  } catch (e) { next(e); }
});

// -- talking to other apps --------------------------------------------------

router.post('/events', requireScope('events.emit'), async (req, res, next) => {
  try {
    if (!req.body?.event) throw badRequest('event is required');
    res.status(202).json(await events.emit({
      workspaceId: req.app_ctx.workspaceId,
      installationId: req.app_ctx.installationId,
      event: req.body.event,
      payload: req.body.payload ?? {},
    }));
  } catch (e) { next(e); }
});

router.post('/capabilities/:capabilityId', requireScope('capability.invoke'), async (req, res, next) => {
  try {
    res.json(await capabilities.invoke({
      workspaceId: req.app_ctx.workspaceId,
      capabilityId: req.params.capabilityId,
      payload: req.body ?? {},
      caller: { appId: req.app_ctx.appId, installationId: req.app_ctx.installationId },
    }));
  } catch (e) { next(e); }
});

router.post('/tasks', requireScope('tasks.schedule', 'notifications.create'), async (req, res) => {
  if (req.app_ctx.anonymous) throw badRequest('Scheduling requires an authenticated application');
  if (typeof req.body?.idempotencyKey !== 'string' || !req.body.idempotencyKey.trim() ||
      req.body.idempotencyKey.length > 150) throw badRequest('A task needs an idempotency key');
  const input = validateTask('notification', req.body?.input);
  const task = await submitTask({
    workspaceId: req.app_ctx.workspaceId, installationId: req.app_ctx.installationId,
    userId: req.app_ctx.userId, kind: 'notification', input,
    idempotencyKey: req.app_ctx.installationId + ':' + req.body?.idempotencyKey,
    runAt: req.body?.runAt,
  });
  res.status(202).json({ task });
});

// An app can read only the tasks it scheduled itself.
router.get('/tasks/:taskId', requireScope('tasks.schedule'), async (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.taskId)) throw notFound('No such task');
  const task = await one(
    `select id, kind, state, run_at, attempts, error_code, result, created_at, updated_at from platform.tasks
      where id = $1 and workspace_id = $2 and installation_id = $3`,
    [req.params.taskId, req.app_ctx.workspaceId, req.app_ctx.installationId]
  );
  if (!task) throw notFound('No such task');
  res.json({ task });
});

router.post('/tasks/:taskId/cancel', requireScope('tasks.schedule'), async (req, res) => {
  res.json(await cancelTask({
    workspaceId: req.app_ctx.workspaceId, installationId: req.app_ctx.installationId,
    taskId: req.params.taskId,
  }));
});

router.get('/files', requireScope('files.read'), async (req,res) => {
  if (req.app_ctx.anonymous) throw badRequest('Files require an authenticated application');
  res.json({files: await listFiles({workspaceId:req.app_ctx.workspaceId,installationId:req.app_ctx.installationId})});
});
router.post('/files', requireScope('files.write'), async (req,res) => {
  if (req.app_ctx.anonymous) throw badRequest('Files require an authenticated application');
  res.status(201).json({file: await putFile({
    workspaceId:req.app_ctx.workspaceId,installationId:req.app_ctx.installationId,
    name:req.body?.name,base64:req.body?.base64,
  })});
});
router.get('/files/:fileId', requireScope('files.read'), async (req,res) => {
  if (req.app_ctx.anonymous) throw badRequest('Files require an authenticated application');
  sendFile(res,await getFile({
    workspaceId:req.app_ctx.workspaceId,installationId:req.app_ctx.installationId,id:req.params.fileId,
  }));
});
