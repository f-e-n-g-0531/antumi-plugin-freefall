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
transport.stderr?.on('data', (d) => process.stderr.write('[mcp] ' + d));
const client = new Client({ name: 'verify', version: '0.0.1' });
await client.connect(transport, { timeout: 15000 });
const { tools } = await client.listTools();
console.log('tools:', tools.map((t) => t.name).join(','));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args ?? {} }, undefined, { timeout: 120000 });
  const text = (r.content ?? []).map((c) => c.text ?? '').join('\n');
  console.log(name, '->', r.isError ? 'ERROR ' + text : text.slice(0, 300));
  return { isError: r.isError, text };
};
await call('liveStart');
await call('liveStatus');
await call('liveAct', { lines: ['move 200 150'], mode: 'dry-run' });
await call('liveAct', { lines: ['move 260 180'], mode: 'dry-run' });
await call('liveAct', { lines: ['move 320 210'], mode: 'drive' });
await call('liveObserve');
await call('liveStop');
await client.close();
console.log('done');
