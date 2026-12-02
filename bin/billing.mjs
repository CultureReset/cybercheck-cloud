#!/usr/bin/env node
// Operator tool for plans and subscriptions.
//   node bin/billing.mjs plan plan.json            define or update a plan
//   node bin/billing.mjs assign WORKSPACE_UUID PLAN_ID [status]
//   node bin/billing.mjs show WORKSPACE_UUID
// plan.json: { "id": "pro", "name": "Pro", "entitlements": { "features": ["messaging.sms"],
//              "limits": [{ "meter": "model.tokens", "period": "month", "limit": 1000000 }] } }
import fs from 'node:fs';
import { connect, close } from '../src/db.js';
import { upsertPlan, assignPlan, entitlementsFor } from '../src/billing.js';

const [command, a, b, c] = process.argv.slice(2);
await connect();
try {
  if (command === 'plan') console.log(JSON.stringify(await upsertPlan(JSON.parse(fs.readFileSync(a, 'utf8')))));
  else if (command === 'assign') console.log(JSON.stringify(await assignPlan({ workspaceId: a, planId: b, status: c ?? 'active' })));
  else if (command === 'show') console.log(JSON.stringify(await entitlementsFor(a), null, 2));
  else { console.error('usage: billing.mjs plan FILE | assign WORKSPACE PLAN [status] | show WORKSPACE'); process.exitCode = 2; }
} finally { await close(); }
