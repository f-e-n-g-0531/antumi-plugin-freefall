import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict'
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'plugin', 'mcp.mjs');
const transport = new StdioClientTransport({
  command: 'node',
  args: ['--disallow-code-generation-from-strings', entry],
  stderr: 'pipe',
});
const client = new Client({ name: 'verify-adapter', version: '0.0.1' });
await client.connect(transport, { timeout: 15000 });
try {
  for (const name of ['start','start','stop']) {
    const r = await client.callTool({ name, arguments: {} }, undefined, { timeout: 30000 })
    assert.ok(!r.isError, r.content[0]?.text)
    assert.match(r.content[0].text, name === 'start' ? /0\.3\.0/ : /已关闭/)
  }
  console.log('Adapter start, reuse, stop OK')
} finally { await client.close() }
