import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'plugin', 'mcp.mjs');
const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'pipe',
});
const client = new Client({ name: 'verify-adapter', version: '0.0.1' });
await client.connect(transport, { timeout: 15000 });
const r = await client.callTool({ name: 'start', arguments: {} }, undefined, { timeout: 30000 });
const text = (r.content ?? []).map((c) => c.text ?? '').join('\n');
console.log('start ->', r.isError ? 'ERROR ' + text : text);
await client.close();
