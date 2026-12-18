import { PluginError } from '@antumi/plugin-sdk'
import { listWindows } from '../windows.js'
import { captureToDataDir } from '../backend/screenshot.js'
import { captureSize } from '../windows.js'
import { adapterFor, liveSession, notice } from './runtime.js'
import { windowsSummary } from './format.js'

type CommandCtx = Parameters<typeof adapterFor>[0]

/** Freefall plugin commands, ids match manifest contributes.commands. */
export const commands = {
  async listWindows() {
    return notice(async () => {
      const wins = await listWindows()
      return wins.length ? windowsSummary(wins) : '未发现窗口'
    })
  },
  async listTasks(_args: unknown, ctx: CommandCtx) {
    const tasks = await (await adapterFor(ctx)).tasks()
    return { notice: tasks.length ? JSON.stringify(tasks).slice(0, 500) : '当前插件会话没有任务' }
  },
  async startFreefall(_args: unknown, ctx: CommandCtx) {
    return notice(async () => (await adapterFor(ctx)).start())
  },
  async stopFreefall(_args: unknown, ctx: CommandCtx) {
    return notice(async () => (await adapterFor(ctx)).stop())
  },
  async runTask(args: any, ctx: CommandCtx) {
    return notice(async () => JSON.stringify(await (await adapterFor(ctx)).submit(args?.params)))
  },
  async taskStatus(args: any, ctx: CommandCtx) {
    return notice(async () => JSON.stringify((await adapterFor(ctx)).status(Number(args?.params?.id))))
  },
  async capture(_args: unknown, ctx: { dataDir: string }) {
    return notice(() => captureToDataDir(ctx.dataDir))
  },
  async liveStart() {
    return notice(() => liveSession().start())
  },
  async liveStop() {
    return notice(() => liveSession().stop())
  },
  async liveStatus() {
    return notice(async () => JSON.stringify(liveSession().status()))
  },
  async liveAct(args: any) {
    return notice(async () => {
      const raw = args?.params?.lines
      const lines = Array.isArray(raw) ? raw.map(String) : []
      if (!lines.length) throw new PluginError('lines 必须是非空字符串数组')
      const mode = args?.params?.mode == null ? undefined : (String(args.params.mode) as 'dry-run' | 'background' | 'drive')
      const result = await liveSession().act(lines, mode)
      const size = captureSize()
      return JSON.stringify(size ? { ...result, screenshotSize: size, scaleHint: '截图宽 ' + Math.max(size.width, size.height) + ' 像素对应 live 坐标 1280' } : result)
    })
  },
  async liveMode(args: any) {
    return notice(async () => {
      const mode = String(args?.params?.mode || '')
      if (!['dry-run', 'background', 'drive'].includes(mode)) throw new PluginError('mode 必须是 dry-run/background/drive')
      return JSON.stringify(await liveSession().setMode(mode as 'dry-run' | 'background' | 'drive'))
    })
  },
  async liveObserve() {
    return notice(async () => {
      const value: any = await liveSession().observe()
      return JSON.stringify({
        mode: value?.mode,
        label: value?.label,
        frameSeq: value?.frame?.seq,
        jpegLength: typeof value?.jpeg === 'string' ? value.jpeg.length : 0,
      })
    })
  },
  async liveFrame() {
    return notice(async () => {
      const value: any = await liveSession().observe()
      return JSON.stringify({
        mode: value?.mode,
        label: value?.label,
        frameSeq: value?.frame?.seq,
        jpegLength: typeof value?.jpeg === 'string' ? value.jpeg.length : 0,
        note: '图像内容走 MCP 工具 liveFrame，命令通道只回元数据',
      })
    })
  },
}
