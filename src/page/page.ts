/**
 * Freefall plugin settings: three fields (exe/config/endpoint) with
 * save and connection test. Values persist via the plugin backend page
 * handlers in src/entries/pages.ts.
 */
import { connect } from '@antumi/plugin-sdk/page'

type Saved = { freefallExe?: string; freefallConfig?: string; freefallEndpoint?: string }

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error('missing element ' + id)
  return el as T
}
const exe = byId<HTMLInputElement>('freefallExe')
const config = byId<HTMLInputElement>('freefallConfig')
const endpoint = byId<HTMLInputElement>('freefallEndpoint')
const save = byId<HTMLButtonElement>('save')
const test = byId<HTMLButtonElement>('test')
const retry = byId<HTMLButtonElement>('retry')
const msg = byId<HTMLSpanElement>('msg')
const fields = { freefallExe: exe, freefallConfig: config, freefallEndpoint: endpoint }

const show = (kind: 'ok' | 'err' | '', text: string) => {
  msg.textContent = text
  msg.className = 'msg ' + kind
}
const busy = (on: boolean) => {
  save.disabled = on
  test.disabled = on
  for (const input of Object.values(fields)) input.disabled = on
}

// Only fixed backend messages are safe to show from a rejected page call.
const endpointError = '模型服务端点必须是无凭据、查询参数和锚点的 https:// 地址'
const saveErrors = new Set([
  endpointError,
  '无法准备 MCP 本地配置，Antumi 设置未写入。请检查本地配置目录后重试。',
  '另一个 Freefall 设置保存正在进行，请稍后重新打开设置并重试。',
  '无法确认 Antumi 设置已保存，MCP 本地配置未更新。请重新打开设置确认后重试。',
  'Antumi 设置已保存，MCP 本地配置未更新。请检查本地配置目录并重新保存。',
])
let host: Awaited<ReturnType<typeof connect>> | undefined

async function load() {
  busy(true)
  retry.hidden = true
  show('', '正在加载设置…')
  try {
    host ??= await connect()
    const value = (await host.call<{ value?: Saved }>('getSettings'))?.value
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error()
    const keys = Object.keys(fields) as (keyof Saved)[]
    if (keys.some((key) => Object.hasOwn(value, key) && typeof value[key] !== 'string')) throw Error()
    for (const key of keys) fields[key].value = value[key] ?? ''
    show('', '')
    busy(false)
  } catch {
    show('err', host ? '读取 Freefall 设置失败，请重试加载。' :
      '连接 Antumi 设置页失败，请重试加载，或关闭后重新打开设置。')
    retry.hidden = false
  }
}

async function perform(method: 'saveSettings' | 'testConnection') {
  if (!host || save.disabled) return
  const saving = method === 'saveSettings'
  busy(true)
  show('', saving ? '正在保存设置…' : '正在测试连接…')
  try {
    const params = {
      freefallExe: exe.value.trim(),
      freefallConfig: config.value.trim(),
      freefallEndpoint: endpoint.value.trim(),
    }
    const res = saving
      ? await host.call<{ notice: string }>('saveSettings', params)
      : await host.call<{ notice: string }>('testConnection', params)
    if (typeof res?.notice !== 'string' || !res.notice) throw Error()
    show('ok', res.notice)
  } catch (error) {
    const detail = error instanceof Error ? error.message : ''
    if (saving) {
      show('err', saveErrors.has(detail) ? detail :
        '无法确认保存结果，Antumi 和 MCP 设置可能未同步。请重新打开设置确认后重试。')
    } else {
      show('err', detail === endpointError ? detail : '连接测试失败，请检查 Freefall 安装和设置后重试。')
    }
  } finally {
    busy(false)
  }
}

save.addEventListener('click', () => perform('saveSettings'))
test.addEventListener('click', () => perform('testConnection'))
retry.addEventListener('click', () => {
  if (!retry.hidden) void load()
})
void load()
