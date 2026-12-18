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
  private proc?: ChildProcess
  private token?: string
  private controlPort?: number
  private output = ''
  private startedAt?: number
  private mode: 'dry-run' | 'background' | 'drive' = 'drive'
  private lastResult?: string

  get running() {
    return this.proc !== undefined && this.proc.exitCode === null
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

  async start() {
    if (this.running) return 'Freefall live drive 已在运行'
    const { python, site } = installation()
    const here = path.dirname(fileURLToPath(import.meta.url))
    const candidates = [path.join(here, DRIVER), path.join(here, '..', DRIVER), path.join(process.cwd(), DRIVER)]
    const driver = candidates.find((p) => existsSync(p))
    if (!driver) throw Error('插件包缺少 driver.py，请重新安装插件')
    this.output = ''
    this.proc = spawn(python, ['-I', '-B', driver, site], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc.stdout?.on('data', (chunk: Buffer) => this.onOutput(chunk))
    this.proc.stderr?.on('data', (chunk: Buffer) => this.onOutput(chunk))
    const exited = new Promise<never>((_, reject) => {
      this.proc!.once('exit', (code) =>
        reject(new Error('Freefall live drive 进程提前退出(code=' + code + '): ' + this.output.slice(-300))),
      )
    })
    const ready = (async () => {
      const deadline = Date.now() + READY_TIMEOUT_MS
      while (Date.now() < deadline && this.running) {
        if (this.controlPort && this.token) {
          await new Promise((r) => setTimeout(r, 1200)) // drive session + first frames
          return
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      throw new Error('Freefall live drive 启动超时: ' + this.output.slice(-300))
    })()
    try {
      await Promise.race([ready, exited])
    } catch (e) {
      await this.stop()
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
    if (!this.controlPort || !this.token) throw new Error('live drive 未运行，先调用 liveStart')
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.controlPort!, '127.0.0.1')
      let buf = ''
      const fail = (err: Error) => {
        clearTimeout(timer)
        sock.destroy()
        reject(err)
      }
      const timer = setTimeout(() => fail(new Error('live drive 请求超时')), timeoutMs)
      sock.on('error', (e) => fail(new Error('live drive 连接失败: ' + e.message)))
      sock.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        if (!buf.includes('\n')) return
        clearTimeout(timer)
        sock.destroy()
        try {
          const parsed = JSON.parse(buf.trim())
          if (parsed.error) reject(new Error(String(parsed.error)))
          else resolve(parsed.value)
        } catch {
          reject(new Error('live drive 响应解析失败: ' + buf.slice(0, 200)))
        }
      })
      sock.on('connect', () => sock.write(JSON.stringify({ token: this.token, ...req }) + '\n'))
    })
  }

  async act(lines: string[], mode?: 'dry-run' | 'background' | 'drive') {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    if (mode && mode !== this.mode) await this.setMode(mode)
    const value = await this.request({ op: 'act', lines }, ACT_TIMEOUT_MS)
    this.lastResult = JSON.stringify(value)
    return value
  }

  async observe() {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    return this.request({ op: 'observe' }, 15_000)
  }

  async setMode(mode: 'dry-run' | 'background' | 'drive') {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    await this.request({ op: 'set_mode', mode }, 10_000)
    this.mode = mode
    return { mode }
  }

  async stop() {
    const proc = this.proc
    this.proc = undefined
    this.controlPort = undefined
    this.token = undefined
    if (!proc) return 'live drive 未在运行'
    proc.removeAllListeners('exit')
    proc.kill()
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


