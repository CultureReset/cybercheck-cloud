import { Router } from 'express';
import { requireUser, requireWorkspaceRole } from '../auth.js';
import { listChannels, addSuppression, removeSuppression, listSuppressions } from '../../channels.js';
import { entitlementsFor, handleBillingWebhook } from '../../billing.js';
import { createFeed, listFeeds, revokeFeed, renderFeed } from '../../calendar-feed.js';

// Mounted at /v1. Workspace-scoped routes need an administrator; the two
// token-addressed routes (calendar feed, billing webhook) carry their own credential.
export const router = Router();
const admin = [requireUser, requireWorkspaceRole(['owner', 'admin'])];
const member = [requireUser, requireWorkspaceRole(['owner', 'admin', 'member', 'viewer'])];

router.get('/workspaces/:workspaceId/channels', ...admin, (req, res) => res.json({ channels: listChannels(req.workspace.id) }));
router.get('/workspaces/:workspaceId/messaging/suppressions', ...admin, async (req, res) => res.json({ suppressions: await listSuppressions(req.workspace.id) }));
router.post('/workspaces/:workspaceId/messaging/suppressions', ...admin, async (req, res) => {
  res.status(201).json(await addSuppression({ workspaceId: req.workspace.id, userId: req.user.id, channelType: req.body?.channelType, address: req.body?.address, reason: req.body?.reason }));
});
router.post('/workspaces/:workspaceId/messaging/suppressions/remove', ...admin, async (req, res) => {
  res.json(await removeSuppression({ workspaceId: req.workspace.id, channelType: req.body?.channelType, address: req.body?.address }));
});

router.get('/workspaces/:workspaceId/entitlements', ...member, async (req, res) => res.json(await entitlementsFor(req.workspace.id)));

router.get('/workspaces/:workspaceId/calendar-feeds', ...admin, async (req, res) => res.json({ feeds: await listFeeds(req.workspace.id) }));
router.post('/workspaces/:workspaceId/calendar-feeds', ...admin, async (req, res) => {
  const { label, namespace, table, summary, start, end, description } = req.body ?? {};
  res.status(201).json(await createFeed({ workspaceId: req.workspace.id, userId: req.user.id, label, namespace, table, summary, start, end: end ?? null, description: description ?? null }));
});
router.delete('/workspaces/:workspaceId/calendar-feeds/:feedId', ...admin, async (req, res) => {
  res.json(await revokeFeed({ workspaceId: req.workspace.id, userId: req.user.id, feedId: req.params.feedId }));
});

// Calendar clients cannot send headers, so the secret is in the path. Never logged by the platform; revocable.
router.get('/calendar/:token.ics', async (req, res) => {
  const body = await renderFeed(req.params.token);
  res.set({ 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' }).send(body);
});

router.post('/billing/webhook', async (req, res) => {
  res.json(await handleBillingWebhook({ rawBody: req.rawBody, signature: req.get('x-nextgent-signature') }));
});
