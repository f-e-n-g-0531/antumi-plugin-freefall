/**
 * Long-lived live/drive session: spawns driver.py inside Freefall's bundled
 * Python and uses its private stdio pipes. Works on Windows and macOS.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createHmac, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DriverPipe } from './backend/driverPipe.js'
import { installation } from './install.js'

export type Region = { x: number; y: number; width: number; height: number }
type Mode = 'dry-run' | 'drive'
const DRIVER = 'driver.py'
const ACT_TIMEOUT_MS = 30_000
type ActOptions = { operationId?: string; verifyEffect?: 'visual-change'; effectTimeoutMs?: number; effectRegion?: Region }
type Operation = { digest: string; session: number; receipt?: Record<string, unknown> }
// Never evict a used ID and silently accept the same mutation again.
const MAX_OPERATIONS = 4096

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
  private mode?: Mode
  private lastResult?: string
  private lastStop?: string
  private forced = false
  private startCancelled = false
  private acting = false
  private session = 0
  private readonly digestKey = randomBytes(32)
  private readonly operations = new Map<string, Operation>()
  private previousTyping?: string

  get running() {
    return !this.closing && !!this.pipe?.connected && this.startedAt !== undefined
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

  async start(): Promise<string> {
    if (this.closing) throw Error('live drive 正在停止')
    if (this.opening) return this.opening
    if (this.running) return 'Freefall live drive 已在运行'
    if (this.pipe) {
      if (!this.pipe.exited) throw Error('旧 live drive 进程尚未确认退出')
      await this.stop()
      return this.start()
    }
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
    this.lastStop = undefined
    this.forced = false
    this.startCancelled = false
    let pipe: DriverPipe
    try {
      pipe = new DriverPipe(spawn(python, ['-I', '-B', driver, site], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }), () => { void this.stop() })
    } catch {
      throw Error('live drive 启动失败，无法创建驱动进程')
    }
    this.pipe = pipe
    try {
      const ready = await pipe.ready as { mode?: unknown } | undefined
      if (this.closing || this.pipe !== pipe || !pipe.connected)
        throw Error('live drive 启动已取消')
      if (ready?.mode !== 'drive' && ready?.mode !== 'dry-run') throw Error('live drive 启动响应无效')
      this.mode = ready.mode
    } catch {
      const cancelled = this.startCancelled
      if (this.pipe === pipe) await this.stop()
      const exit = pipe.proc.exitCode ?? pipe.proc.signalCode
      throw Error(cancelled ? 'live drive 启动已取消' :
        `live drive 启动未完成（${pipe.exited ? `退出 ${exit ?? '未启动'}` : '退出未确认'}）`)
    }
    this.session++
    this.previousTyping = undefined
    this.startedAt = Date.now()
    return this.mode === 'drive' ? 'Freefall live drive 就绪（Drive 模式，真实输入）' :
      'Freefall live drive 就绪（dry-run 模式，模拟输入）'
  }

  private async request(req: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const pipe = this.pipe
    if (!this.running || !pipe) throw Error('live drive 未运行，先调用 liveStart')
    const value = await pipe.request(req, timeoutMs)
    if (pipe !== this.pipe) throw Error('live drive 已停止')
    return value
  }

  private digest(parts: unknown[]) {
    return createHmac('sha256', this.digestKey).update(JSON.stringify(parts)).digest('hex')
  }

  async act(lines: string[], mode?: 'dry-run' | 'background' | 'drive', settleMs = 0, targetPid?: number,
            targetHwnd?: string, returnFrame = false, coordinateContext?: string, options: ActOptions = {}) {
    if (!this.running) throw new Error('live drive 未运行，先调用 liveStart')
    if (mode !== undefined) this.validateMode(mode)
    if (this.acting) throw Error('liveAct 正在执行，请等待结果')
    const { operationId, verifyEffect, effectTimeoutMs, effectRegion } = options
    const target = [mode ?? this.mode, targetPid, targetHwnd, coordinateContext, lines]
    let operation: Operation | undefined
    if (operationId !== undefined) {
      if (!/^[a-zA-Z0-9_.:-]{1,96}$/.test(operationId)) throw Error('Invalid operationId')
      const digest = this.digest([...target, mode, settleMs, returnFrame, verifyEffect, effectTimeoutMs, effectRegion])
      const prior = this.operations.get(operationId)
      if (prior) {
        if (prior.session !== this.session || !prior.receipt) throw Error('operationId 已使用，结果或会话已失效；请核对界面，未重放输入')
        if (prior.digest !== digest || prior.receipt.mode !== this.mode) throw Error('operationId 与原请求或当前模式冲突，未重放输入')
        // This is a historical receipt, not a new observation or mode change.
        return { ...prior.receipt, replayed: true, verifyBeforeRetry: true }
      }
      if (this.operations.size >= MAX_OPERATIONS) throw Error('operationId 记录已满，未执行输入')
      operation = { digest, session: this.session }
      this.operations.set(operationId, operation)
    }
    this.acting = true
    try {
      const value = await this.request({ op: 'act', expectedMode: this.mode, mode, lines, settleMs, targetPid,
        targetHwnd, returnFrame, coordinateContext, verifyEffect, effectTimeoutMs, effectRegion },
        ACT_TIMEOUT_MS + (verifyEffect ? 3000 + (effectTimeoutMs ?? 800) : 0))
      if (!value?.outcomeUnknown) this.syncMode(value)
      const typing = value.mode === 'drive' && lines.some(line => /^type\s/.test(line)) ? this.digest(target) : undefined
      if (typing && typing === this.previousTyping) value.repeatWarning = 'repeated_typing_check_field'
      this.previousTyping = value.ok ? typing : undefined
      if (operation && !value.outcomeUnknown) {
        // Keep no typed text, arbitrary SDK errors or historical images in the ledger.
        const { mode, ok, completed, failedLine, frameSeq, effect, repeatWarning } = value
        const reason = /^[a-z_]{1,64}$/.test(value.reason ?? '') ? value.reason : ok ? undefined : 'command_refused_or_failed'
        operation.receipt = { mode, ok, completed, failedLine, frameSeq, effect, repeatWarning, reason }
      }
      this.lastResult = JSON.stringify({ ...value, jpeg: undefined })
      return value
    } catch (error) {
      if (!this.running) this.lastResult = JSON.stringify({ ok: false, outcomeUnknown: true, verifyBeforeRetry: true })
      throw error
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
    this.validateMode(mode)
    if (this.acting) throw Error('liveAct 正在执行，请等待结果')
    this.acting = true
    try {
      const value = await this.request({ op: 'set_mode', mode }, 10_000)
      this.syncMode(value)
      return { mode: this.mode }
    } finally {
      this.acting = false
    }
  }

  private validateMode(mode: string) {
    if (mode !== 'dry-run' && mode !== 'drive') throw Error('后台控制请用 Windows submit 并指定应用。live 仅支持 dry-run 和 drive。')
  }

  private syncMode(value: { mode?: unknown } | undefined) {
    if (value?.mode !== 'dry-run' && value?.mode !== 'drive') {
      const pipe = this.pipe
      pipe?.close()
      void this.stop()
      throw Error('live drive 模式未确认，操作结果未知，请核对界面后再决定是否重试')
    }
    this.mode = value.mode
  }

  async stop() {
    if (this.closing) return this.closing
    if (this.opening && this.pipe?.connected && this.startedAt === undefined) this.startCancelled = true
    this.closing = Promise.resolve().then(() => this.closeProcess())
    try {
      return await this.closing
    } finally {
      this.closing = undefined
    }
  }

  private async closeProcess() {
    const pipe = this.pipe
    if (!pipe) return this.lastStop ?? 'live drive 未在运行'
    const { proc } = pipe
    const ready = this.startedAt !== undefined && pipe.connected
    this.startedAt = undefined
    this.mode = undefined
    if (ready) await pipe.request({ op: 'shutdown' }, 1000).catch(() => {})
    pipe.close()
    if (!(await pipe.waitForExit(3000))) {
      this.forced = true
      try { proc.kill('SIGKILL') } catch {}
      if (!(await pipe.waitForExit(1000))) return 'live drive 进程退出与输入释放均未确认，旧进程退出前无法重启'
    }
    if (!this.forced) await pipe.waitForDrain(250)
    this.pipe = undefined
    this.lastStop = !this.forced && pipe.releaseConfirmed === true ? '已停止 live drive，输入释放已确认' :
      'live drive 进程已退出，输入释放未确认'
    return this.lastStop
  }
}


