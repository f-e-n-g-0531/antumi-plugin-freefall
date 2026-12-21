import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { taskSchema } from '../freefall.js'
import type { Desktop } from '../freefall.js'
import type { LiveDrive } from '../live.js'
import { listWindows } from '../windows.js'

type Engines = { desktop: Desktop; live: LiveDrive }

const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })
function withFrame({ jpeg, ...result }: { jpeg?: string; [key: string]: unknown }) {
  if (!jpeg) return reply(result)
  return { content: [...reply(result).content, { type: 'image' as const, mimeType: 'image/jpeg', data: jpeg }] }
}
const region = z.object({
  x: z.int().nonnegative(), y: z.int().nonnegative(),
  width: z.int().positive(), height: z.int().positive(),
}).strict()
const summarizeFrame = (value: any) => ({
  mode: value?.mode,
  label: value?.label,
  frameSeq: value?.seq,
  geometry: value?.geometry,
  jpegLength: value?.jpegLength ?? value?.jpeg?.length ?? 0,
})

/** Register all Freefall MCP tools on one server instance. */
export function buildTools(server: McpServer, engines: Engines) {
  const { desktop, live } = engines
  server.registerTool('windows', {
    description: 'Windows: find desktop windows by PID or part of a title. Returns process, foreground state, minimized state, desktop bounds and HWND. Use targetPid and targetHwnd for precise input.',
    inputSchema: { pid: z.int().positive().optional(), title: z.string().trim().min(1).max(256).optional() },
  }, async ({pid, title}) => {
    const windows: Awaited<ReturnType<typeof listWindows>> = live.running && process.platform === 'win32'
      ? await live.windows() : await listWindows(desktop.exe)
    return reply(windows.filter(w => (!pid || w.pid === pid) && (!title || w.title.toLowerCase().includes(title.toLowerCase()))))
  })
  server.registerTool('start', {
    description: 'Start a private Freefall 0.3.0 adapter and check compatibility. Automatically called by submit.',
  }, async () => reply(await desktop.start()))
  server.registerTool('submit', {
    description: 'Control one running Windows application with Freefall 0.3.0 (Windows only). Provide app process name and a bounded text task. Default dry-run. Use background for authorized clicks and typing. Sends target app windows, UI text and task to the configured model service. PID checks identity only. Poll status with returned id. Never retry a mutation without checking its effect.',
    inputSchema: taskSchema,
  }, async (args) => reply(await desktop.submit(args)))
  server.registerTool('tasks', {
    description: 'List last 20 tasks in this plugin session only.',
  }, async () => reply(desktop.tasks()))
  server.registerTool('status', {
    description: 'Read a submitted task. returned means the client exited normally. Independently verify the effect.',
    inputSchema: { id: z.number().int().positive() },
  }, async ({ id }) => reply(desktop.status(id)))
  server.registerTool('liveStart', {
    description: 'Start the long-lived Freefall drive session: local brain plus plugin drive client with real input. Reuse it for many act calls; do not restart per action.',
  }, async () => reply(await live.start()))
  server.registerTool('liveAct', {
    description: 'Real foreground input in drive, simulation in dry-run. Use liveFrame pixels. Commands: move X Y, click X Y, double X Y, drag X Y X2 Y2, scroll X Y DX DY (positive DY down), type "text", press ctrl+a, wait MS. For a known menu use click, wait 400, click. settleMs waits for a fresh frame after input. Check ok, completed and failedLine. Verify effects via liveFrame before any retry. Use submit for background.',
    inputSchema: {
      settleMs: z.int().min(0).max(3000).default(0),
      targetPid: z.int().positive().optional().describe('Windows: use PID from windows to check pointer targets and keyboard focus before input.'),
      targetHwnd: z.string().regex(/^[a-f0-9]{1,16}$/i).optional().describe('Optional Windows top-level window handle from windows. Requires targetPid.'),
      returnFrame: z.boolean().default(false).describe('Include one fresh image after successful input in the same response.'),
      lines: z.array(z.string().trim().min(1).max(2000)).min(1).max(16),
      mode: z.enum(['dry-run', 'drive']).optional(),
    },
  }, async (args) => withFrame(await live.act(args.lines, args.mode, args.settleMs, args.targetPid, args.targetHwnd, args.returnFrame)))
  server.registerTool('liveDisplay', {
    description: 'List displays. Pass a one-based index to select that display for subsequent commands and get its frame. Main display first.',
    inputSchema: { index: z.int().positive().optional() },
  }, async ({ index }) => withFrame(await live.displays(index)))
  server.registerTool('liveObserve', {
    description: 'Get live drive session state (mode, label, frame seq, jpeg length). Metadata only, no image bytes. Call liveFrame to actually look at the screen.',
  }, async () => reply(summarizeFrame(await live.observe())))
  server.registerTool('liveFrame', {
    description: 'Return the newest live drive screen frame as an image content block plus session metadata. Use after liveAct to verify what actually changed, or to locate UI coordinates before acting (coordinates are pixels of this frame, max edge 1280).',
  }, async () => {
    const value = await live.observe(true)
    const jpeg = typeof value?.jpeg === 'string' ? value.jpeg : ''
    const meta = summarizeFrame(value)
    const content = jpeg
      ? [{ type: 'image' as const, data: jpeg, mimeType: 'image/jpeg' }, { type: 'text' as const, text: JSON.stringify(meta) }]
      : [{ type: 'text' as const, text: JSON.stringify({ ...meta, error: 'no frame yet' }) }]
    return { content }
  })
  server.registerTool('liveCapture', {
    description: 'Inspect a region in original resolution using liveFrame coordinates. Default returns a PNG image. Set save=true for a temporary file path only, suitable for upload.',
    inputSchema: { region, save: z.boolean().default(false) },
  }, async ({ region, save }) => {
    const { png, ...meta } = await live.capture(region, save)
    if (!png) return reply(meta)
    return { content: [{ type: 'image' as const, mimeType: 'image/png', data: png }, ...reply(meta).content] }
  })
  server.registerTool('liveRecord', {
    description: 'Start a local GIF recording of a visible region in liveFrame pixels. Returns immediately. Use liveAct during recording. Keep region unobscured. Limit 48 million native pixels across frames. Poll liveRecording until done before liveStop.',
    inputSchema: {
      region,
      seconds: z.int().min(1).max(15).default(5),
      fps: z.int().min(1).max(20).default(10),
      highlight: z.boolean().default(true).describe('Highlight liveAct clicks in the GIF. Disable for a clean animation preview.'),
    },
  }, async ({ region, seconds, fps, highlight }) => reply(await live.record(region, seconds, fps, highlight)))
  server.registerTool('liveRecording', {
    description: 'Read GIF state and local file path when done. stop=true ends capture early and starts encoding. No image frames are returned.',
    inputSchema: { stop: z.boolean().default(false) },
  }, async ({ stop }) => reply(await live.recording(stop)))
  server.registerTool('liveMode', {
    description: 'Switch the live drive session mode. dry-run simulates, drive uses the real keyboard and mouse. Windows background requires submit.',
    inputSchema: { mode: z.enum(['dry-run', 'drive']) },
  }, async ({ mode }) => reply(await live.setMode(mode)))
  server.registerTool('liveStatus', {
    description: 'Show live drive session state: running, mode, uptime and last result.',
  }, async () => reply(live.status()))
  server.registerTool('liveStop', {
    description: 'Stop the live drive session and its brain. Held keys and mouse buttons are released.',
  }, async () => reply(await live.stop()))
  server.registerTool('stop', {
    description: 'Cancel this session task and stop its adapter. Other sessions are unaffected.',
  }, async () => reply(await desktop.stop()))
}
