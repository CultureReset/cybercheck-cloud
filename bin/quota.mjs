#!/usr/bin/env node
// Operator tool: quotas are set by whoever runs the platform, never by the
// workspace they limit, so there is deliberately no HTTP route that writes them.
//   node bin/quota.mjs set WORKSPACE_UUID model.requests day 1000
//   node bin/quota.mjs remove WORKSPACE_UUID model.requests day
//   node bin/quota.mjs show WORKSPACE_UUID
import { connect, close } from '../src/db.js';
import { setQuota, removeQuota, usageSummary } from '../src/usage.js';

const [command, workspaceId, meter, period, limit] = process.argv.slice(2);
await connect();
try {
  if (command === 'set') console.log(JSON.stringify(await setQuota({ workspaceId, meter, period, limit: Number(limit) })));
  else if (command === 'remove') console.log(JSON.stringify(await removeQuota({ workspaceId, meter, period })));
  else if (command === 'show') console.log(JSON.stringify(await usageSummary(workspaceId), null, 2));
  else { console.error('usage: quota.mjs set|remove|show WORKSPACE_UUID [METER PERIOD [LIMIT]]'); process.exitCode = 2; }
} finally {
  await close();
}
