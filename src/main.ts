import { PluginError, runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { Desktop } from './freefall.js'
import { captureScreen, listWindows } from './windows.js'
import { LiveDrive } from './live.js'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

let adapter: Desktop | undefined
let live: LiveDrive | undefined
function getAdapter(settings: Record<string, unknown>) {
  return (adapter ??= new Desktop(
    String(settings.freefallExe || '').trim(),
    String(settings.freefallConfig || '').trim() || undefined,
    String(settings.freefallEndpoint || '').trim() || undefined,
  ))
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
    async listTasks(_args, { settings }) {
      const tasks = getAdapter(settings).tasks()
      return { notice: tasks.length ? JSON.stringify(tasks).slice(0, 500) : '当前插件会话没有任务' }
    },
    async startFreefall(_args, { settings }) {
      return notice(() => getAdapter(settings).start())
    },
    async stopFreefall(_args, { settings }) {
      return notice(() => getAdapter(settings).stop())
    },
    async runTask(args, { settings }) {
      return notice(async () => JSON.stringify(await getAdapter(settings).submit(args?.params)))
    },
    async taskStatus(args, { settings }) {
      return notice(async () => JSON.stringify(getAdapter(settings).status(Number(args?.params?.id))))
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


