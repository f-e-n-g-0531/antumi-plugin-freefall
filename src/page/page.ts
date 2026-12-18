/**
 * Sidebar Freefall setup page: three fields (exe/config/endpoint) with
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
const msg = byId<HTMLSpanElement>('msg')

const show = (kind: 'ok' | 'err', text: string) => {
  msg.textContent = text
  msg.className = 'msg ' + kind
}
const busy = (on: boolean) => {
  save.disabled = on
  test.disabled = on
}

async function main() {
  const host = await connect()
  try {
    const saved = await host.call<{ value?: Saved }>('getSettings')
    exe.value = saved?.value?.freefallExe ?? ''
    config.value = saved?.value?.freefallConfig ?? ''
    endpoint.value = saved?.value?.freefallEndpoint ?? ''
  } catch (e) {
    show('err', e instanceof Error ? e.message : String(e))
  }
  save.addEventListener('click', async () => {
    busy(true)
    try {
      const res = await host.call<{ notice: string }>('saveSettings', {
        freefallExe: exe.value.trim(),
        freefallConfig: config.value.trim(),
        freefallEndpoint: endpoint.value.trim(),
      })
      show('ok', res?.notice ?? '已保存')
    } catch (e) {
      show('err', e instanceof Error ? e.message : String(e))
    } finally {
      busy(false)
    }
  })
  test.addEventListener('click', async () => {
    busy(true)
    show('ok', '正在测试连接…')
    try {
      await host.call('saveSettings', {
        freefallExe: exe.value.trim(),
        freefallConfig: config.value.trim(),
        freefallEndpoint: endpoint.value.trim(),
      })
      const res = await host.call<{ notice: string }>('testConnection')
      show('ok', res?.notice ?? '连接正常')
    } catch (e) {
      show('err', e instanceof Error ? e.message : String(e))
    } finally {
      busy(false)
    }
  })
}
void main()
