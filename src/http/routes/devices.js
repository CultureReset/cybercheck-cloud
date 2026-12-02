import { Router } from 'express';
import { authenticateDevice } from '../../devices.js';
import { toolsFor, runAgentRead } from '../../agent-tools.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { config } from '../../config.js';

export const router = Router();

router.post('/heartbeat', async (req, res) => {
  const device = await authenticateDevice(req.get('authorization'));
  res.json({ id: device.id, kind: device.kind });
});

export async function mcp(req, res) {
  const origin = req.get('origin');
  if (origin && ![new URL(config.platformUrl).origin, ...config.dashboardOrigins].includes(origin)) {
    return res.status(403).json({ error: { message: 'Origin is not permitted' } });
  }
  const device = await authenticateDevice(req.get('authorization'), 'agent');
  const server = new Server(
    { name: 'next-gent', version: config.version },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await toolsFor(device)).map(tool => ({
      name: tool.capability_id,
      description: tool.summary ?? 'Read from the installed application',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (Object.keys(params.arguments ?? {}).length) throw new Error('This tool accepts no arguments');
      const result = await runAgentRead(device, params.name);
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const message = error.status === 403 ? error.message : 'The read could not be completed';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
