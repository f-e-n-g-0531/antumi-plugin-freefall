/**
 * Submit-path engine: wraps the bundled adapter.py as an MCP client and
 * manages single-app background tasks. Windows only; configuration comes
 * from src/config/store.ts via the entries layer.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'
import manifest from '../manifest.json' with { type: 'json' }
import { listWindows } from './windows.js'
import { verifyWindowsClient } from './install.js'

export const taskSchema = z
  .object({
    app: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^\\/:*?"<>|\x00-\x1f]+$/)
      .refine((s) => !s.startsWith('-')),
    pid: z.number().int().positive().optional(),
    text: z.string().trim().min(1).max(4096),
    mode: z.enum(['dry-run', 'background']).default('dry-run'),
    seconds: z.number().int().min(1).max(300).default(60),
  })
  .strict()

type RecordEntry = { id: number; app: string; mode: string; state: string; output?: string }
export class Desktop {
  private client?: Client
  private opening?: Promise<string>
  private active?: AbortController
  private entries: RecordEntry[] = []
  private seq = 0
  private generation = 0
  constructor(
    readonly exe?: string,
    private config?: string,
    private endpoint?: string,
  ) {}

  async start() {
    if (this.opening) return this.opening
    if (this.client) {
      await this.client.ping({ timeout: 3000 })
      return 'Freefall 0.3.0 适配器已运行'
    }
    this.opening = this.connect()
    try {
      return await this.opening
    } finally {
      this.opening = undefined
    }
  }

  private async connect() {
    const { python, bridge, version } = await verifyWindowsClient(this.exe)
    const client = new Client({ name: manifest.id, version: manifest.version })
    const transport = new StdioClientTransport({
      command: python,
      args: ['-I', '-B', bridge, 'mcp'],
      stderr: 'pipe',
      env: {
        FREEFALL_ADAPTER_CONFIG: this.config || process.env.FREEFALL_ADAPTER_CONFIG || '',
        FREEFALL_ADAPTER_ENDPOINT: this.endpoint || process.env.FREEFALL_ADAPTER_ENDPOINT || '',
      },
    })
    transport.stderr?.on('data', () => {})
    client.onclose = () => {
      if (this.client === client) this.client = undefined
    }
    try {
      await client.connect(transport, { timeout: 12000 })
      const { tools } = await client.listTools(undefined, { timeout: 5000 })
      if (!tools.some((t) => t.name === 'freefall_windows_task'))
        throw Error('本机适配器缺少 freefall_windows_task')
      this.client = client
      return 'Freefall ' + version + ' 适配器就绪，任务启动时自动创建独立 brain'
    } catch (e) {
      await client.close()
      throw e
    }
  }

  tasks() {
    return this.entries.map(({ id, app, mode, state }) => ({ id, app, mode, state }))
  }
  status(id: number) {
    const task = this.entries.find((x) => x.id === id)
    if (!task) throw Error('当前插件会话中没有该任务')
    return task
  }

  private async checkWindow(app: string, pid?: number) {
    if (!app.trim()) throw Error('请指定目标进程名')
    const matches = (await listWindows(this.exe)).filter(
      (w) => w.processName.toLowerCase() === app.toLowerCase(),
    )
    const pids = new Set(matches.map((w) => w.pid))
    if (!matches.some((w) => !w.minimized)) throw Error('未找到可用的目标窗口，应用可能已最小化')
    if (pids.size !== 1 || (pid && !pids.has(pid)))
      throw Error('应用存在多个窗口进程或 PID 已变化，无法按进程名安全定位')
    return matches[0]!.pid
  }

  async submit(input: unknown) {
    const generation = this.generation
    const task = taskSchema.parse(input)
    if (this.active) throw Error('已有运行中的任务')
    const app = task.app.replace(/\.exe$/i, '')
    const pid = await this.checkWindow(app, task.pid)
    if (generation !== this.generation) throw Error('任务已取消')
    await this.start()
    await this.checkWindow(app, pid)
    if (generation !== this.generation || this.active || !this.client)
      throw Error('会话状态已变化，未提交任务')
    const entry: RecordEntry = { id: ++this.seq, app, mode: task.mode, state: 'running' }
    this.entries.unshift(entry)
    this.entries.length = Math.min(20, this.entries.length)
    const controller = (this.active = new AbortController())
    const { text, mode, seconds } = task
    void this.client
      .callTool({ name: 'freefall_windows_task', arguments: { app, text, mode, seconds } }, undefined, {
        timeout: (seconds + 30) * 1000,
        signal: controller.signal,
      })
      .then((result) => {
        const report = Array.isArray(result.content)
          ? result.content.map((c) => c.text || '').join('\n')
          : ''
        entry.output = report.slice(-4000)
        entry.state = result.isError || !report || /ok=false/i.test(report) ? 'error' : 'returned'
      })
      .catch((e) => {
        entry.state = controller.signal.aborted ? 'cancelled' : 'error'
        entry.output = String(e)
      })
      .finally(() => {
        if (this.active === controller) this.active = undefined
      })
    return { ...entry }
  }

  async stop() {
    this.generation++
    await this.opening?.catch(() => {})
    const client = this.client
    this.active?.abort()
    this.client = undefined
    if (client) await client.close()
    return client ? '已关闭本会话的 Freefall 适配器' : '本会话没有运行中的适配器'
  }
}

