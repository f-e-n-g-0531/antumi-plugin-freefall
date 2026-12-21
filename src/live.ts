/**
 * Long-lived live/drive session: spawns driver.py inside Freefall's bundled
 * Python and uses its private stdio pipes. Works on Windows and macOS.
 */
import { spawn } from 'node:child_process'
import { DriverPipe } from './backend/driverPipe.js'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { installation } from './install.js'

export type Region = { x: number; y: number; width: number; height: number }
const DRIVER = 'driver.py'
const ACT_TIMEOUT_MS = 30_000

export type LiveStatus = {
  running: boolean
  mode?: string
  startedAt?: number
  lastResult?: string
}

/** One long-lived Freefall drive brain driven through the plugin's own client. */
export class LiveDrive {
  constructor(private exe?: string) {}
  private closing?: Promise<string>
  private pipe?: DriverPipe
  private startedAt?: number
  private mode: 'dry-run' | 'background' | 'drive' = 'drive'
  private lastResult?: string
  private acting = false

  get running() {
    return !!this.pipe?.connected && this.startedAt !== undefined
  }

  status(): LiveStatus {
    return {
      running: this.running,
      mode: this.running ? this.mode : undefined,
      startedAt: this.startedAt,
      lastResult: this.lastResult,
    }
  }

  private opening?: Promise<string>

  async start() {
    if (this.closing) throw Error('live drive 正在停止')
    if (this.opening) return this.opening
    if (this.running) return 'Freefall live drive 已在运行'
    this.opening = this.launch()
    try {
      return await this.opening
    } finally {
      this.opening = undefined
    }
  }

  private async launch() {
    const { python, site } = installation(this.exe)
    const here = path.dirname(fileURLToPath(import.meta.url))
    const driver = path.join(here, DRIVER)
    if (![DRIVER, 'live_media.py', 'live_target.py', 'live_windows.py'].every((file) => existsSync(path.join(here, file))))
      throw Error('插件包缺少 live 驱动，请重新安装插件')
    this.lastResult = undefined
    this.startedAt = undefined
    const pipe = new DriverPipe(spawn(python, ['-I', '-B', driver, site], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }))
    this.pipe = pipe
    try {
      if (await pipe.ready !== true || this.pipe !== pipe || !pipe.connected)
        throw Error('live drive 启动已取消')
    } catch (e) {
      if (this.pipe === pipe) await this.stop()
      throw e
    }
    this.startedAt = Date.now()
    this.mode = 'drive'
    return 'Freefall live drive 就绪（Drive 模式，真实输入）'
  }

  private async request(req: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const pipe = this.pipe
    if (!this.running || !pipe) throw Error('live drive 未运行，先调用 liveStart')
    const value = await pipe.request(req, timeoutMs)
    if (pipe !== this.pipe) throw Error('live drive 已停止')
    return value
  }

  async act(lines: string[], mode?: 'dry-run' | 'background' | 'drive', settleMs = 0, targetPid?: number,
            targetHwnd?: string, returnFrame = false) {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    if (this.acting) throw Error('liveAct 正在执行，请等待结果')
    this.acting = true
    try {
      if (mode && mode !== this.mode) await this.changeMode(mode)
      const value = await this.request({ op: 'act', expectedMode: this.mode, lines, settleMs, targetPid, targetHwnd, returnFrame }, ACT_TIMEOUT_MS)
      this.lastResult = JSON.stringify({...value, jpeg: undefined})
      return value
    } finally {
      this.acting = false
    }
  }

  async capture(region: Region, save = false) {
    return this.request({ op: 'capture', region, save }, 15_000)
  }

  async record(region: Region, seconds: number, fps: number, highlight: boolean) {
    return this.request({ op: 'record', region, seconds, fps, highlight }, 5_000)
  }

  async recording(stop = false) {
    return this.request({ op: stop ? 'recordStop' : 'recordStatus' }, 5_000)
  }

  async windows() {
    return this.request({ op: 'windows' }, 5000)
  }

  async displays(index?: number) {
    return this.request(index == null ? { op: 'displays' } : { op: 'select', index }, 5000)
  }

  async observe(image = false) {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    return this.request({ op: 'observe', image }, 15_000)
  }

  async setMode(mode: 'dry-run' | 'background' | 'drive') {
    if (this.acting) throw Error('liveAct 正在执行，请等待结果')
    this.acting = true
    try {
      return await this.changeMode(mode)
    } finally {
      this.acting = false
    }
  }

  private async changeMode(mode: 'dry-run' | 'background' | 'drive') {
    if (mode !== 'dry-run' && mode !== 'drive') throw Error('后台控制请用 Windows submit 并指定应用。live 仅支持 dry-run 和 drive。')
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    await this.request({ op: 'set_mode', mode }, 10_000)
    this.mode = mode
    return { mode }
  }

  async stop() {
    if (this.closing) return this.closing
    this.closing = this.closeProcess()
    try {
      return await this.closing
    } finally {
      this.closing = undefined
    }
  }

  private async closeProcess() {
    const pipe = this.pipe
    if (!pipe) return 'live drive 未在运行'
    const { proc } = pipe
    const ready = this.running
    this.pipe = undefined
    this.startedAt = undefined
    if (ready) await pipe.request({ op: 'shutdown' }, 1000).catch(() => {})
    else if (pipe.connected) proc.kill()
    pipe.close()
    if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return '已停止 live drive'
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {}
        resolve()
      }, 3000)
      proc.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
    return '已停止 live drive'
  }
}


