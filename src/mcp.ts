/**
 * MCP server entry (freefall_control). Tool registration lives in
 * src/entries/mcpTools.ts; engines are per-process singletons here.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import manifest from '../manifest.json' with { type: 'json' }
import { Desktop, taskSchema } from './freefall.js'
import { listWindows } from './windows.js'
import { LiveDrive } from './live.js'
import { buildTools } from './entries/mcpTools.js'

const desktop = new Desktop()
const live = new LiveDrive()
const server = new McpServer({ name: 'freefall_control', version: manifest.version })

buildTools(server, { desktop, live })
server.server.onclose = () => {
  void desktop.stop()
  void live.stop()
}
await server.connect(new StdioServerTransport())
