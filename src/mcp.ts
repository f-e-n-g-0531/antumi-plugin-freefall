import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import manifest from '../manifest.json' with { type: 'json' }
import { Desktop, taskSchema } from './freefall.js'
import { listWindows } from './windows.js'
import { LiveDrive } from './live.js'

const server = new McpServer({ name: 'freefall_control', version: manifest.version })
const desktop = new Desktop()
const live = new LiveDrive()
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })
server.registerTool(
  'windows',
  {
    description:
      'List open windows with actual process names, PID, minimized state and title. Check uniqueness before control.',
  },
  async () => reply(await listWindows()),
)
server.registerTool(
  'start',
  {
    description:
      'Start a private Freefall 0.3.0 adapter and check compatibility. Automatically called by submit.',
  },
  async () => reply(await desktop.start()),
)
server.registerTool(
  'submit',
  {
    description:
      'Control one running Windows application with Freefall 0.3.0 (Windows only). Provide app process name and a bounded text task. Default dry-run. Use background for authorized clicks and typing. Sends target app windows, UI text and task to the configured model service. PID checks identity only. Poll status with returned id. Never retry a mutation without checking its effect.',
    inputSchema: taskSchema,
  },
  async (args) => reply(await desktop.submit(args)),
)
server.registerTool(
  'tasks',
  { description: 'List last 20 tasks in this plugin session only.' },
  async () => reply(desktop.tasks()),
)
server.registerTool(
  'status',
  {
    description:
      'Read a submitted task. returned means the client exited normally. Independently verify the effect.',
    inputSchema: { id: z.number().int().positive() },
  },
  async ({ id }) => reply(desktop.status(id)),
)
server.registerTool(
  'liveStart',
  {
    description:
      'Start the long-lived Freefall drive session: local brain plus plugin drive client with real input. Reuse it for many act calls; do not restart per action.',
  },
  async () => reply(await live.start()),
)
server.registerTool(
  'liveAct',
  {
    description:
      'Send command lines (move/click/drag/scroll/type/press/wait/open) in the current mode, default drive with real input. Coordinates are pixels of the captured virtual screen (max edge 1280). One call can batch several lines. Verify effects with liveObserve or screenshots before retrying.',
    inputSchema: {
      lines: z.array(z.string().trim().min(1).max(2000)).min(1).max(16),
      mode: z.enum(['dry-run', 'background', 'drive']).optional(),
    },
  },
  async (args) => reply(await live.act(args.lines, args.mode)),
)
server.registerTool(
  'liveObserve',
  {
    description:
      'Get the newest screen frame (base64 JPEG) and session state from the live drive session. Use it to verify what the last act actually changed.',
  },
  async () => {
    const value: any = await live.observe()
    return reply({
      mode: value?.mode,
      label: value?.label,
      frameSeq: value?.frame?.seq,
      jpegLength: typeof value?.jpeg === 'string' ? value.jpeg.length : 0,
    })
  },
)
server.registerTool(
  'liveMode',
  {
    description:
      'Switch the live drive session mode. dry-run simulates, background and drive inject input.',
    inputSchema: { mode: z.enum(['dry-run', 'background', 'drive']) },
  },
  async ({ mode }) => reply(await live.setMode(mode)),
)
server.registerTool(
  'liveStatus',
  { description: 'Show live drive session state: running, mode, uptime and last result.' },
  async () => reply(live.status()),
)
server.registerTool(
  'liveStop',
  { description: 'Stop the live drive session and its brain. Held keys and mouse buttons are released.' },
  async () => reply(await live.stop()),
)
server.registerTool(
  'stop',
  { description: 'Cancel this session’s task and stop its adapter. Other sessions are unaffected.' },
  async () => reply(await desktop.stop()),
)
server.server.onclose = () => {
  void desktop.stop()
  void live.stop()
}
await server.connect(new StdioServerTransport())

