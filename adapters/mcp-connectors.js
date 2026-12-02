import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { resolveSecret } from '../src/secrets.js';
import { badRequest, forbidden, notFound, PlatformError } from '../src/errors.js';

const capability = z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/).max(64);
const schema = z.array(z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  workspaceId: z.string().uuid(),
  url: z.string().url(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  secretName: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/).optional(),
  readTools: z.array(z.object({
    name: z.string().min(1).max(100), capability,
    // Which argument names carry the search text and the result count, for tools used by the knowledge API.
    queryArg: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).optional(),
    limitArg: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).optional(),
  }).strict()).min(1).max(30),
}).strict()).max(100);

export function connectorsFor(workspaceId) {
  const entries = schema.parse(JSON.parse(process.env.NEXTGENT_CONNECTORS ?? '[]'));
  const capabilities = [];
  const ids = [];
  for (const entry of entries) {
    const url = new URL(entry.url);
    if (Boolean(entry.apiKeyEnv) === Boolean(entry.secretName) || url.username || url.password || url.hash || url.search ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) {
      throw new Error('Invalid connector configuration');
    }
    ids.push(entry.id);
    capabilities.push(...entry.readTools.map(tool => tool.capability));
  }
  if (new Set(ids).size !== ids.length || new Set(capabilities).size !== capabilities.length) {
    throw new Error('Duplicate connector identifiers');
  }
  return entries.filter(entry => entry.workspaceId === workspaceId);
}

export async function readConnector({ workspaceId, connectorId, capability, args = {} }) {
  const connector = connectorsFor(workspaceId).find(entry => entry.id === connectorId);
  if (!connector) throw notFound('No such connector');
  const tool = connector.readTools.find(tool => tool.capability === capability);
  if (!tool) throw forbidden('This connector capability has not been granted');
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 32000) {
    throw badRequest('Invalid tool arguments');
  }
  const token = connector.secretName ? await resolveSecret(workspaceId,connector.secretName) : process.env[connector.apiKeyEnv];
  if (!token) throw forbidden('Connector credentials are unavailable');
  const client = new Client({ name:'nextgent-connector',version:'1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(connector.url), {
      requestInit: { redirect:'error',headers:{authorization:`Bearer ${token}`} },
    }), { timeout: 10000 });
    const listed = await client.listTools(undefined, { timeout:10000 });
    const found = listed.tools.find(candidate => candidate.name === tool.name);
    if (!found || found.annotations?.readOnlyHint !== true) throw forbidden('The configured tool must advertise read-only access');
    const result = await client.callTool({name:tool.name,arguments:args}, undefined, {timeout:20000});
    if (result.isError) throw new PlatformError(502,'connector_failed','The connector could not complete the read');
    return result;
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError(502,'connector_unavailable','The connector did not complete the request');
  } finally {
    await client.close();
  }
}
