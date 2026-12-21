/**
 * MCP server entry (freefall_control). Tool registration lives in
 * src/entries/mcpTools.ts; engines are per-process singletons here.
 */
import './backend/mcpDependencies.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import manifest from '../manifest.json' with { type: 'json' }
import { createDesktop } from './backend/desktop.js'
import { readProfile } from './config/profile.js'
import { LiveDrive } from './live.js'
import { buildTools } from './entries/mcpTools.js'

const config = await readProfile()
const desktop = createDesktop(config)
const live = new LiveDrive(desktop.exe)
const server = new McpServer({ name: 'freefall_control', version: manifest.version })

buildTools(server, { desktop, live })
server.server.onclose = () => {
  void desktop.stop()
  void live.stop()
}
await server.connect(new StdioServerTransport())
