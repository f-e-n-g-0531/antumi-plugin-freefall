/**
 * Long-lived live/drive session: spawns driver.py inside Freefall's bundled
 * Python and talks to its loopback control port. Works on Windows and macOS.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { installation } from './install.js'

export type Region = { x: number; y: number; width: number; height: number }
const DRIVER = 'driver.py'
const READY_TIMEOUT_MS = 30_000
const ACT_TIMEOUT_MS = 30_000

export type LiveStatus = {
  running: boolean
  mode?: string
  controlPort?: number
  startedAt?: number
  lastResult?: string
}

/** One long-lived Freefall drive brain driven through the plugin's own client. */
export class LiveDrive {
  constructor(private exe?: string) {}
  private closing?: Promise<string>
  private proc?: ChildProcess
  private token?: string
  private controlPort?: number
  private output = ''
  private startedAt?: number
  private mode: 'dry-run' | 'background' | 'drive' = 'drive'
  private lastResult?: string
  private acting = false

  get running() {
    return this.proc !== undefined && this.proc.exitCode === null && this.proc.signalCode === null && !!this.controlPort
  }

  status(): LiveStatus {
    return {
      running: this.running,
      mode: this.running ? this.mode : undefined,
      controlPort: this.controlPort,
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
    this.controlPort = undefined
    this.token = undefined
    this.startedAt = undefined
    this.output = ''
    this.proc = spawn(python, ['-I', '-B', driver, site], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const current = this.proc
    current.stdout?.on('data', (chunk: Buffer) => {
      if (this.proc === current) this.onOutput(chunk)
    })
    current.stderr?.resume()
    const exited = new Promise<never>((_, reject) => {
      this.proc!.once('error', reject)
      this.proc!.once('exit', (code) =>
        reject(new Error('Freefall live drive 进程提前退出(code=' + code + ')')),
      )
    })
    const ready = (async () => {
      const deadline = Date.now() + READY_TIMEOUT_MS
      while (Date.now() < deadline && this.proc === current && current.exitCode === null) {
        if (this.controlPort && this.token) return
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error('Freefall live drive 启动超时或已取消')
    })()
    try {
      await Promise.race([ready, exited])
      if (this.proc !== current) throw Error('live drive 启动已取消')
    } catch (e) {
      if (this.proc === current) await this.stop()
      throw e
    }
    this.mode = 'drive'
    return 'Freefall live drive 就绪（Drive 模式，真实输入）'
  }

  private onOutput(chunk: Buffer) {
    this.output += chunk.toString('utf8')
    if (this.output.length > 64_000) this.output = this.output.slice(-32_000)
    const m = this.output.match(/\{"ready":\s*true,\s*"control":\s*(\d+),\s*"token":\s*"([0-9a-f]+)"\}/)
    if (m && !this.controlPort) {
      this.controlPort = Number(m[1])
      this.token = m[2]
      this.startedAt = Date.now()
    }
  }

  private async request(req: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const port = this.controlPort
    const token = this.token
    if (!this.running || !port || !token) throw new Error('live drive 未运行，先调用 liveStart')
    const current = this.proc
    return new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1')
      let buf = ''
      const fail = (err: Error) => {
        clearTimeout(timer)
        sock.destroy()
        reject(err)
      }
      const timer = setTimeout(() => fail(new Error('live drive 请求超时')), timeoutMs)
      sock.on('error', (e) => fail(new Error('live drive 连接失败: ' + e.message)))
      sock.on('end', () => fail(new Error('live drive 连接已关闭')))
      sock.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        if (!buf.includes('\n')) return
        clearTimeout(timer)
        sock.destroy()
        try {
          const parsed = JSON.parse(buf.trim())
          if (req.op !== 'shutdown' && current !== this.proc) reject(new Error('live drive 已停止'))
          else if (parsed.error) reject(new Error(String(parsed.error)))
          else resolve(parsed.value)
        } catch {
          reject(new Error('live drive 响应解析失败'))
        }
      })
      sock.on('connect', () => sock.write(JSON.stringify({ token, ...req }) + '\n'))
    })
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
    const proc = this.proc
    const shutdown = this.running && this.controlPort ? this.request({ op: 'shutdown' }, 1000).catch(() => {}) : undefined
    this.proc = undefined
    this.startedAt = undefined
    this.controlPort = undefined
    this.token = undefined
    if (!proc) return 'live drive 未在运行'
    if (!shutdown) proc.kill()
    await shutdown
    proc.stdin?.end()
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


