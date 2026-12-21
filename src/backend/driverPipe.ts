import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type Reply = { id: number; value?: unknown; error?: string }

/** One private stdio channel per driver. Shutdown must work while an act is pending. */
export class DriverPipe {
  private seq = 0
  private pending = new Map<number, (reply: Reply) => void>()
  private closed = false
  readonly ready: Promise<unknown>

  constructor(readonly proc: ChildProcessWithoutNullStreams) {
    this.ready = this.wait(0, 30_000)
    proc.stderr.resume()
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      try {
        const reply: Reply = JSON.parse(line)
        if (!Number.isSafeInteger(reply.id)) throw Error()
        this.pending.get(reply.id)?.(reply)
      } catch {
        this.close('live drive 响应解析失败')
      }
    })
    const disconnected = () => this.close('live drive 管道已关闭')
    lines.on('close', disconnected)
    lines.on('error', disconnected)
    proc.stdin.on('error', disconnected)
    proc.on('error', disconnected)
    proc.once('close', disconnected)
  }

  get connected() {
    return !this.closed && this.proc.exitCode === null && this.proc.signalCode === null
  }

  private wait(id: number, timeout: number) {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error(id ? 'live drive 请求超时' : 'live drive 启动超时'))
      }, timeout)
      const finish = (reply: Reply) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (reply.error !== undefined) reject(Error(reply.error))
        else resolve(reply.value)
      }
      this.pending.set(id, finish)
    })
  }

  request(payload: Record<string, unknown>, timeout: number) {
    if (!this.connected) throw Error('live drive 管道已关闭')
    const id = ++this.seq
    const line = JSON.stringify({ ...payload, id }) + '\n'
    const response = this.wait(id, timeout)
    this.proc.stdin.write(line)
    return response
  }

  close(error = 'live drive 已停止') {
    if (this.closed) return
    this.closed = true
    for (const [id, finish] of this.pending) finish({ id, error })
    this.proc.stdin.end()
  }
}
