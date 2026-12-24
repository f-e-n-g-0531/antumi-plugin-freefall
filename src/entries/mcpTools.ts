import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { taskSchema } from '../freefall.js'
import type { Desktop } from '../freefall.js'
import type { LiveDrive } from '../live.js'
import { focusInfo, listWindows } from '../windows.js'
import { SUPPORTED_FREEFALL_VERSIONS } from '../install.js'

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
  coordinateContext: value?.coordinateContext,
  jpegLength: value?.jpegLength ?? value?.jpeg?.length ?? 0,
})

/** Register all Freefall MCP tools on one server instance. */
export function buildTools(server: McpServer, engines: Engines) {
  const { desktop, live } = engines
  // Choose a transport for each scan, never cache the list across a submit.
  const scanWindows = (): ReturnType<typeof listWindows> => live.running && process.platform === 'win32'
    ? live.windows() : listWindows(desktop.exe)
  server.registerTool('windows', {
    description: 'Windows: find desktop windows by PID or part of a title. Returns process, foreground state, minimized state, desktop bounds and HWND. Use targetPid and targetHwnd for precise input.',
    inputSchema: { pid: z.int().positive().optional(), title: z.string().trim().min(1).max(256).optional() },
  }, async ({pid, title}) => {
    const windows = await scanWindows()
    return reply(windows.filter(w => (!pid || w.pid === pid) && (!title || w.title.toLowerCase().includes(title.toLowerCase()))))
  })
  server.registerTool('start', {
    description: `Start a private Freefall adapter (${SUPPORTED_FREEFALL_VERSIONS.join(' or ')}) and check compatibility. Automatically called by submit.`,
  }, async () => reply(await desktop.start()))
  server.registerTool('submit', {
    description: 'Control one running Windows application with Freefall (Windows only). Provide app process name and a bounded text task. Default dry-run. Use background for authorized clicks and typing. Sends target app windows, UI text and task to the configured model service. The adapter verifies the PID before launch. The client then resolves the app by name, so the target can still change. Poll status with returned id. Never retry a mutation without checking its effect.',
    inputSchema: taskSchema,
  }, async (args) => reply(await desktop.submit(args, scanWindows)))
  server.registerTool('tasks', {
    description: 'List last 20 tasks in this plugin session only.',
  }, async () => reply(desktop.tasks()))
  server.registerTool('status', {
    description: 'Read a submitted task. On failure inspect reason, outcomeUnknown and verifyBeforeRetry. acknowledgedCommands counts client acknowledgements, not business steps. returned means normal exit only. Independently verify the effect; never blindly resubmit.',
    inputSchema: { id: z.number().int().positive() },
  }, async ({ id }) => reply(desktop.status(id)))
  server.registerTool('liveStart', {
    description: 'Start the long-lived Freefall drive session: local brain plus plugin drive client with real input. Reuse it for many act calls; do not restart per action.',
  }, async () => reply(await live.start()))
  server.registerTool('liveAct', {
    description: 'Real foreground input in drive, simulation in dry-run. Use liveFrame pixels and coordinateContext. Commands: move X Y, click X Y, double X Y, drag X Y X2 Y2, scroll X Y DX DY (positive DY down), type "text", press ctrl+a, wait MS. For a known menu use click, wait 400, click. Use returnFrame for immediate feedback and settleMs when the UI needs time. Check ok, completed and failedLine. Verify effects before any retry. Use submit for background.',
    inputSchema: {
      operationId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/).optional().describe('Unique opaque ID per intended batch. Reuse only for the identical request in this MCP process. replayed=true is a historical receipt without a new image or input. Never retry an unknown outcome blindly.'),
      verifyEffect: z.literal('visual-change').optional().describe('In drive compare a fresh before/after view. effect.status: changed, unchanged or unchecked. Not proof of task success. No automatic retry.'),
      effectRegion: region.optional().describe('Optional liveFrame pixel region for verifyEffect. Prefer the control or scroll area; animation elsewhere can mislead.'),
      effectTimeoutMs: z.int().min(1).max(3000).optional().describe('With verifyEffect, watch for change up to this long after settleMs (default 800); return early on change.'),
      settleMs: z.int().min(0).max(3000).default(0),
      targetPid: z.int().positive().optional().describe('Windows: use PID from windows to check pointer targets and keyboard focus before input.'),
      targetHwnd: z.string().regex(/^[a-f0-9]{1,16}$/i).optional().describe('Optional Windows top-level window handle from windows. Requires targetPid.'),
      returnFrame: z.boolean().default(false).describe('Include one fresh image after input and settleMs, when feedback is available.'),
      coordinateContext: z.string().min(1).max(128).optional().describe('Copy from liveFrame or liveDisplay to reject coordinates from a previous session or display geometry.'),
      lines: z.array(z.string().trim().min(1).max(2000)).min(1).max(16),
      mode: z.enum(['dry-run', 'drive']).optional(),
    },
  }, async (args) => withFrame(await live.act(args.lines, args.mode, args.settleMs, args.targetPid, args.targetHwnd,
    args.returnFrame, args.coordinateContext, args)))
  server.registerTool('liveDisplay', {
    description: 'List displays. Pass a one-based index to select that display for subsequent commands and get its frame. Main display first.',
    inputSchema: { index: z.int().positive().optional() },
  }, async ({ index }) => withFrame(await live.displays(index)))
  server.registerTool('liveObserve', {
    description: 'Get live drive session state (mode, label, frame seq, jpeg length). Metadata only, no image bytes. Call liveFrame to actually look at the screen.',
    inputSchema: { focusPid: z.int().positive().optional().describe('Windows only: optionally sample focused UIA role and password flag for this PID, never its text. Separate snapshot; unchecked is not safe to type.') },
  }, async ({ focusPid }) => {
    const state = summarizeFrame(await live.observe())
    return reply(focusPid ? { ...state, focus: await focusInfo(focusPid) } : state)
  })
  server.registerTool('liveFrame', {
    description: 'Return a fresh live drive screen frame as an image content block plus session metadata. Use its pixels and coordinateContext in liveAct. For immediate feedback after liveAct, request returnFrame in that call.',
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
    description: 'Stop the live drive session and its brain. Reports process exit and confirmation of held key and mouse button release.',
  }, async () => reply(await live.stop()))
  server.registerTool('stop', {
    description: 'Cancel this session task and stop its adapter. Other sessions are unaffected.',
  }, async () => reply(await desktop.stop()))
}
