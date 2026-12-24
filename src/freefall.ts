/**
 * Submit-path engine: wraps the bundled adapter.py as an MCP client and
 * manages single-app background tasks. Windows only; configuration comes
 * from src/config/store.ts via the entries layer.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'
import manifest from '../manifest.json' with { type: 'json' }
import { listWindows, type WindowInfo } from './windows.js'
import { verifyWindowsClient } from './install.js'

type ScanWindows = () => Promise<WindowInfo[]>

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

const controlSchema = z.object({
  reason: z.enum(['invalid_config', 'target_changed', 'missing_key', 'dry_run_only', 'stuck', 'all_refused',
    'timeout', 'unverified', 'max_turns', 'stopped', 'agent_acting', 'acting_lock', 'no_change', 'unchecked',
    'instant_failed', 'task_failed', 'confirmation_required', 'command_failed', 'client_failed', 'outcome_unknown']).nullable(),
  acknowledgedCommands: z.int().nonnegative().nullable(),
  outcomeUnknown: z.boolean(),
})

function adapterData(report: string) {
  // Both bundled FastMCP versions serialize a dict as one JSON text block.
  try { return JSON.parse(report) as unknown } catch { return undefined }
}

type RecordEntry = { id: number; app: string; mode: string; state: string; output?: string;
  reason?: string; acknowledgedCommands?: number | null; outcomeUnknown?: boolean;
  verifyBeforeRetry?: boolean; retryable?: boolean }

function failed(entry: RecordEntry, reason: string, unknown: boolean) {
  entry.state = reason === 'cancelled' ? 'cancelled' : 'error'
  entry.reason = reason
  entry.outcomeUnknown = unknown
  entry.retryable = false // no automatic replay, even on a known refusal
  entry.verifyBeforeRetry = unknown || (entry.mode === 'background' && reason !== 'target_changed' && reason !== 'invalid_config')
}
export class Desktop {
  private connection?: { client: Client; version: string; diagnostic: string }
  get connectedVersion() { return this.connection?.version }
  get diagnostic() { return this.connection?.diagnostic ?? '' }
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
    if (this.connection) {
      const { client, version } = this.connection
      await client.ping({ timeout: 3000 })
      return `Freefall ${version} 适配器已运行${this.diagnostic}`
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
      if (this.connection?.client === client) this.connection = undefined
    }
    try {
      await client.connect(transport, { timeout: 12000 })
      const { tools } = await client.listTools(undefined, { timeout: 5000 })
      if (!tools.some((t) => t.name === 'freefall_windows_task'))
        throw Error('本机适配器缺少 freefall_windows_task')
      let diagnostic = ''
      if (tools.some(t => t.name === 'freefall_preflight')) {
        const result = await client.callTool({ name: 'freefall_preflight', arguments: {} }, undefined, { timeout: 5000 })
        const text = Array.isArray(result.content) ? result.content[0]?.text : ''
        const check = z.object({ config: z.enum(['valid', 'invalid', 'missing']) }).safeParse(adapterData(text))
        if (result.isError || !check.success) throw Error('无法验证 Freefall 本地配置')
        diagnostic = { valid: '。启动时 TOML 静态预检通过，未验证凭据或模型服务',
          missing: '。启动时未找到后台任务 TOML，实时控制不受影响',
          invalid: '。启动时 TOML 预检失败，请检查模型名称、端点和 adapter 配置' }[check.data.config]
      }
      this.connection = { client, version, diagnostic }
      return 'Freefall ' + version + ' 适配器就绪，任务启动时自动创建独立 brain' + diagnostic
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

  private async checkWindow(scan: ScanWindows, app: string, pid?: number) {
    if (!app.trim()) throw Error('请指定目标进程名')
    const matches = (await scan()).filter(
      (w) => w.processName.toLowerCase() === app.toLowerCase(),
    )
    const pids = new Set(matches.map((w) => w.pid))
    if (!matches.some((w) => !w.minimized)) throw Error('未找到可用的目标窗口，应用可能已最小化')
    if (pids.size !== 1 || (pid && !pids.has(pid)))
      throw Error('应用存在多个窗口进程或 PID 已变化，无法按进程名安全定位')
    return matches[0]!.pid
  }

  async submit(input: unknown, scan: ScanWindows = () => listWindows(this.exe)) {
    const generation = this.generation
    const task = taskSchema.parse(input)
    if (this.active) throw Error('已有运行中的任务')
    const app = task.app.replace(/\.exe$/i, '')
    const pid = await this.checkWindow(scan, app, task.pid)
    if (generation !== this.generation) throw Error('任务已取消')
    await this.start()
    await this.checkWindow(scan, app, pid)
    if (generation !== this.generation || this.active || !this.connection)
      throw Error('会话状态已变化，未提交任务')
    const entry: RecordEntry = { id: ++this.seq, app, mode: task.mode, state: 'running' }
    this.entries.unshift(entry)
    this.entries.length = Math.min(20, this.entries.length)
    const controller = (this.active = new AbortController())
    const { text, mode, seconds } = task
    void this.connection.client
      .callTool({ name: 'freefall_windows_task', arguments: { app, pid, text, mode, seconds } }, undefined, {
        timeout: (seconds + 30) * 1000,
        signal: controller.signal,
      })
      .then((result) => {
        const report = Array.isArray(result.content)
          ? result.content.map((c) => c.text || '').join('\n')
          : ''
        if (controller.signal.aborted) return failed(entry, 'cancelled', true)
        if (result.isError || !report) return failed(entry, 'outcome_unknown', true)
        const data = result.structuredContent ?? adapterData(report)
        if (data && typeof data === 'object' && 'control' in data) {
          const parsed = controlSchema.safeParse(data.control)
          if (!parsed.success) return failed(entry, 'outcome_unknown', true)
          const { reason, acknowledgedCommands, outcomeUnknown } = parsed.data
          entry.acknowledgedCommands = acknowledgedCommands
          if (reason || outcomeUnknown) return failed(entry, reason ?? 'outcome_unknown', outcomeUnknown)
        }
        if (/ok=false/i.test(report)) return failed(entry, 'command_failed', true)
        entry.output = report.slice(-4000)
        entry.state = 'returned'
      })
      .catch(() => {
        failed(entry, controller.signal.aborted ? 'cancelled' : 'outcome_unknown', true)
      })
      .finally(() => {
        if (this.active === controller) this.active = undefined
      })
    return { ...entry }
  }

  async stop() {
    this.generation++
    await this.opening?.catch(() => {})
    const client = this.connection?.client
    this.active?.abort()
    this.connection = undefined
    if (client) await client.close()
    return client ? '已关闭本会话的 Freefall 适配器' : '本会话没有运行中的适配器'
  }
}

