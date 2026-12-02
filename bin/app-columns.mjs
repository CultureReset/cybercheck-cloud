#!/usr/bin/env node
// Operator tool: permanently drop a retired app column after archiving it.
//   node bin/app-columns.mjs drop NAMESPACE TABLE COLUMN --confirm "drop NAMESPACE.TABLE.COLUMN"
// Back up first (deployment/backup.sh). Refuses while any installation still
// runs a version that declares the column.
import { connect, close } from '../src/db.js';
import { dropRetiredColumn } from '../src/appdata.js';

const [command, namespace, table, column, flag, confirm] = process.argv.slice(2);
if (command !== 'drop' || flag !== '--confirm') {
  console.error('usage: app-columns.mjs drop NAMESPACE TABLE COLUMN --confirm "drop NAMESPACE.TABLE.COLUMN"');
  process.exit(2);
}
await connect();
try {
  console.log(JSON.stringify(await dropRetiredColumn({ namespace, table, column, confirm, operator: process.env.USER ?? 'operator' }), null, 2));
} finally { await close(); }
