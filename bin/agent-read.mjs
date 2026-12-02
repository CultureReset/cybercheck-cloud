#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const endpoint = process.env.NEXTGENT_MCP_URL;
const token = process.env.NEXTGENT_DEVICE_TOKEN;
const capability = process.argv[2];
if (!endpoint || !token) {
  console.error('Set NEXTGENT_MCP_URL and NEXTGENT_DEVICE_TOKEN. Pass a capability name to run it.');
  process.exit(1);
}
const url = new URL(endpoint);
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
  throw new Error('Use HTTPS or a loopback MCP endpoint');
}
const client = new Client({ name: 'nextgent-agent-read', version: '1.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { redirect: 'error', headers: { authorization: `Bearer ${token}` } },
  }));
  const result = capability
    ? await client.callTool({ name: capability, arguments: {} })
    : await client.listTools();
  console.log(JSON.stringify(result.structuredContent ?? result, null, 2));
  if (result.isError) process.exitCode = 1;
} finally {
  await client.close();
}
