import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type Reply = { id: number; value?: unknown; error?: string; outcomeUnknown?: boolean }
type Pending = { finish: (reply: Reply) => void; sideEffect: boolean }

/** One private stdio channel per driver. Shutdown must work while an act is pending. */
export class DriverPipe {
  private seq = 0
  private pending = new Map<number, Pending>()
  private closed = false
  private drained = false
  releaseConfirmed?: boolean
  readonly ready: Promise<unknown>

  constructor(readonly proc: ChildProcessWithoutNullStreams, private onFailure: () => void) {
    this.ready = this.wait(0, 30_000)
    proc.stderr.resume()
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      try {
        const reply: Reply = JSON.parse(line)
        if (!Number.isSafeInteger(reply.id) || (('value' in reply) === ('error' in reply)) ||
          ('error' in reply && typeof reply.error !== 'string')) throw Error()
        if (reply.id === -1) {
          if (typeof reply.value !== 'boolean') throw Error()
          this.releaseConfirmed = reply.value
          this.fail('live drive 驱动已结束输入')
          return
        }
        const pending = this.pending.get(reply.id)
        if (!pending) return
        pending.finish(reply)
        if (reply.outcomeUnknown) this.fail('live drive 已隔离会话')
      } catch {
        this.fail('live drive 响应解析失败')
      }
    })
    const disconnected = () => this.fail('live drive 管道已关闭')
    lines.on('close', disconnected)
    lines.on('error', disconnected)
    proc.stdin.on('error', disconnected)
    proc.on('error', disconnected)
    proc.once('exit', disconnected)
    proc.once('close', () => {
      this.drained = true
      disconnected()
    })
  }

  get connected() {
    return !this.closed && this.proc.exitCode === null && this.proc.signalCode === null
  }

  private wait(id: number, timeout: number, sideEffect = false) {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = id ? 'live drive 请求超时' : 'live drive 启动超时'
        if (sideEffect || id === 0) this.fail(error)
        else finish({ id, error })
      }, timeout)
      const finish = (reply: Reply) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (reply.error !== undefined) reject(Error(reply.outcomeUnknown ? this.unknown(reply.error) : reply.error))
        else resolve(reply.value)
      }
      this.pending.set(id, { finish, sideEffect })
    })
  }

  request(payload: Record<string, unknown>, timeout: number) {
    if (!this.connected) throw Error('live drive 管道已关闭')
    const id = ++this.seq
    const line = JSON.stringify({ ...payload, id }) + '\n'
    const sideEffect = !['observe', 'displays', 'windows', 'recordStatus'].includes(String(payload.op))
    const response = this.wait(id, timeout, sideEffect)
    try {
      this.proc.stdin.write(line, (error) => {
        if (error) this.fail('live drive 管道写入失败')
      })
    } catch {
      this.fail('live drive 管道写入失败')
    }
    return response
  }

  close(error = 'live drive 已停止') {
    if (this.closed) return
    this.closed = true
    for (const [id, { finish, sideEffect }] of this.pending) finish({ id, error, outcomeUnknown: sideEffect })
    // Discard buffered writes when isolating; do not drain them to a timed-out driver.
    this.proc.stdin.destroy()
  }

  private unknown(reason: string) {
    return `${reason}。操作结果未知，请核对界面后再决定是否重试`
  }

  private fail(reason: string) {
    if (this.closed) return
    this.close(reason)
    this.onFailure()
  }

  get exited() {
    return this.proc.exitCode !== null || this.proc.signalCode !== null || !this.proc.pid
  }

  async waitForExit(timeout: number) {
    if (!this.exited) await this.waitForEvent('exit', timeout)
    return this.exited
  }

  async waitForDrain(timeout: number) {
    if (!this.drained && this.releaseConfirmed === undefined) await this.waitForEvent('close', timeout)
  }

  private waitForEvent(event: 'exit' | 'close', timeout: number) {
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.proc.off(event, finish)
        resolve()
      }
      const timer = setTimeout(finish, timeout)
      this.proc.once(event, finish)
    })
  }
}
