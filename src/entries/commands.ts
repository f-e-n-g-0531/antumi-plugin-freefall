import { PluginError } from '@antumi/plugin-sdk'
import { captureToDataDir } from '../backend/screenshot.js'
import { listWindows } from '../windows.js'
import { adapterFor, notice } from './runtime.js'
import { windowsSummary } from './format.js'

type CommandCtx = Parameters<typeof adapterFor>[0]

function requiresMcp(tool: string) {
  return async () => {
    throw new PluginError(`宿主命令每次使用独立进程。请在同一 freefall_control MCP 会话中调用 ${tool}。`)
  }
}

/** Freefall plugin commands, ids match manifest contributes.commands. */
export const commands = {
  async listWindows(_args: unknown, ctx: CommandCtx) {
    return notice(async () => {
      const wins = await listWindows((await adapterFor(ctx)).exe)
      return wins.length ? windowsSummary(wins) : '未发现窗口'
    })
  },
  listTasks: requiresMcp('tasks'),
  async startFreefall(_args: unknown, ctx: CommandCtx) {
    return notice(async () => {
      const desktop = await adapterFor(ctx)
      try {
        await desktop.start()
        return `Freefall ${desktop.connectedVersion} 本地适配器连接诊断通过${desktop.diagnostic}。持续任务请在同一 freefall_control MCP 会话中调用 start 或 submit。`
      } finally {
        await desktop.stop()
      }
    })
  },
  stopFreefall: requiresMcp('stop'),
  runTask: requiresMcp('submit'),
  taskStatus: requiresMcp('status'),
  async capture(_args: unknown, ctx: { dataDir: string }) {
    return notice(() => captureToDataDir(ctx.dataDir))
  },
  liveStart: requiresMcp('liveStart'),
  liveStop: requiresMcp('liveStop'),
  liveStatus: requiresMcp('liveStatus'),
  liveAct: requiresMcp('liveAct'),
  liveMode: requiresMcp('liveMode'),
  liveObserve: requiresMcp('liveObserve'),
  liveFrame: requiresMcp('liveFrame'),
}
