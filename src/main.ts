import { PluginError, runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { Desktop } from './freefall.js'
import { captureScreen, listWindows } from './windows.js'
import { LiveDrive } from './live.js'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

let adapter: Desktop | undefined
let live: LiveDrive | undefined
type ConfigValue = { freefallExe?: string; freefallConfig?: string; freefallEndpoint?: string }
type StoreHost = { storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> } }
type Ctx = { settings: Record<string, unknown>; host: StoreHost }
async function effectiveConfig(ctx: Ctx): Promise<any> {
  const settings = ctx.settings
  try {
    const stored = (await ctx.host.storage.get('config')) as ConfigValue | undefined
    if (stored && typeof stored === 'object') {
      const pick = (v: unknown, fallback: unknown) => (typeof v === 'string' && v.trim() ? v : fallback)
      return {
        freefallExe: pick(stored.freefallExe, settings.freefallExe),
        freefallConfig: pick(stored.freefallConfig, settings.freefallConfig),
        freefallEndpoint: pick(stored.freefallEndpoint, settings.freefallEndpoint),
      }
    }
  } catch {
    // storage unavailable: fall back to declared settings
  }
  return settings
}
function getAdapter(settings: Record<string, unknown>) {
  return (adapter ??= new Desktop(
    String(settings.freefallExe || '').trim(),
    String(settings.freefallConfig || '').trim() || undefined,
    String(settings.freefallEndpoint || '').trim() || undefined,
  ))
}
function adapterFrom(cfg: any) {
  return new Desktop(
    String(cfg.freefallExe || '').trim(),
    String(cfg.freefallConfig || '').trim() || undefined,
    String(cfg.freefallEndpoint || '').trim() || undefined,
  )
}
function getLive() {
  return (live ??= new LiveDrive())
}
async function notice(fn: () => Promise<string>) {
  try {
    return { notice: (await fn()).slice(0, 500) }
  } catch (e) {
    throw new PluginError((e instanceof Error ? e.message : String(e)).slice(0, 300))
  }
}
process.stdin.on('end', () => {
  void adapter?.stop()
  void live?.stop()
})
runPlugin({
  manifest,
  pages: {
    'freefall-setup': {
      async getSettings(_params, { host, settings }) {
        const saved = (await host.storage.get('config')) as ConfigValue | undefined
        const declared = settings as Record<string, unknown>
        const value: ConfigValue = {
          freefallExe: typeof saved?.freefallExe === 'string' ? saved.freefallExe : String(declared.freefallExe ?? ''),
          freefallConfig: typeof saved?.freefallConfig === 'string' ? saved.freefallConfig : String(declared.freefallConfig ?? ''),
          freefallEndpoint: typeof saved?.freefallEndpoint === 'string' ? saved.freefallEndpoint : String(declared.freefallEndpoint ?? ''),
        }
        return { value }
      },
      async saveSettings(params, { host }) {
        const input = (params ?? {}) as Record<string, unknown>
        const valid = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
        const endpoint = valid(input.freefallEndpoint)
        if (endpoint && !/^https:\/\//i.test(endpoint)) throw new PluginError('模型服务端点必须是 https:// 地址')
        const config = valid(input.freefallConfig)
        const exe = valid(input.freefallExe)
        await host.storage.set('config', { freefallExe: exe, freefallConfig: config, freefallEndpoint: endpoint })
        adapter = undefined
        return { notice: '已保存，下次启动适配器生效' }
      },
      async testConnection(_params, ctx) {
        const cfg = await effectiveConfig(ctx)
        const engine = new Desktop(
          String(cfg.freefallExe || '').trim(),
          String(cfg.freefallConfig || '').trim() || undefined,
          String(cfg.freefallEndpoint || '').trim() || undefined,
        )
        try {
          return { notice: await engine.start() }
        } finally {
          await engine.stop().catch(() => {})
        }
      },
    },
  },
  commands: {
    async listWindows() {
      return notice(async () => {
        const wins = await listWindows()
        return wins.length
          ? wins
              .map(
                (w) =>
                  w.processName +
                  ' pid=' +
                  w.pid +
                  (w.minimized ? ' [最小化] ' : ' ') +
                  w.title.slice(0, 48),
              )
              .join('\n')
          : '未发现窗口'
      })
    },
    async listTasks(_args, ctx) {
      const tasks = getAdapter(await effectiveConfig(ctx)).tasks()
      return { notice: tasks.length ? JSON.stringify(tasks).slice(0, 500) : '当前插件会话没有任务' }
    },
    async startFreefall(_args, ctx) {
      return notice(async () => adapterFrom(await effectiveConfig(ctx)).start())
    },
    async stopFreefall(_args, ctx) {
      return notice(async () => adapterFrom(await effectiveConfig(ctx)).stop())
    },
    async runTask(args, ctx) {
      return notice(async () => JSON.stringify(await adapterFrom(await effectiveConfig(ctx)).submit(args?.params)))
    },
    async taskStatus(args, ctx) {
      return notice(async () => JSON.stringify(getAdapter(await effectiveConfig(ctx)).status(Number(args?.params?.id))))
    },
    async capture(_args, { dataDir }) {
      return notice(async () => {
        await mkdir(dataDir, { recursive: true })
        const outPath = path.join(dataDir, 'capture-' + Date.now() + '.png')
        return '截图完成 ' + outPath + '（' + (await captureScreen(outPath)) + '）'
      })
    },
    async liveStart() {
      return notice(() => getLive().start())
    },
    async liveStop() {
      return notice(() => getLive().stop())
    },
    async liveStatus() {
      return notice(async () => JSON.stringify(getLive().status()))
    },
    async liveAct(args) {
      return notice(async () => {
        const lines = Array.isArray(args?.params?.lines) ? args.params.lines.map(String) : []
        if (!lines.length) throw new PluginError('lines 必须是非空字符串数组')
        const mode = args?.params?.mode == null ? undefined : String(args.params.mode) as "dry-run" | "background" | "drive"
        const result = await getLive().act(lines, mode)
        return JSON.stringify(result)
      })
    },
    async liveMode(args) {
      return notice(async () => {
        const mode = String(args?.params?.mode || '')
        if (!['dry-run', 'background', 'drive'].includes(mode)) throw new PluginError('mode 必须是 dry-run/background/drive')
        return JSON.stringify(await getLive().setMode(mode as 'dry-run' | 'background' | 'drive'))
      })
    },
    async liveObserve() {
      return notice(async () => {
        const value: any = await getLive().observe()
        return JSON.stringify({
          mode: value?.mode,
          label: value?.label,
          frameSeq: value?.frame?.seq,
          jpegLength: typeof value?.jpeg === 'string' ? value.jpeg.length : 0,
        })
      })
    },
  },
})


