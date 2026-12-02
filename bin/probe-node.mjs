#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Discovery only: never invoke a tool or print credentials/catalog contents.
let url;
try {
  url = new URL(process.env.NEXTGENT_MCP_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
  if (!process.env.NEXTGENT_MCP_TOKEN?.trim()) throw new Error();
} catch {
  console.error('Set NEXTGENT_MCP_URL to the HTTPS /mcp endpoint and NEXTGENT_MCP_TOKEN through a protected secret.');
  process.exit(2);
}
const client = new Client({ name: 'nextgent-connectivity-probe', version: '1.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { redirect: 'error', headers: { authorization: `Bearer ${process.env.NEXTGENT_MCP_TOKEN.trim()}` } },
  }), { timeout: 15000 });
  const result = await client.listTools(undefined, { timeout: 15000 });
  console.log(JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), status: 'connected', toolCount: result.tools.length }));
} catch {
  console.error('MCP connectivity blocked: verify tailnet access, endpoint and scoped credentials. No tool was invoked.');
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
