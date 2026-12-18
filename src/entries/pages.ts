import { loadForPage, persist, validate } from '../config/store.js'
import { probeDesktop } from '../backend/desktop.js'
import { forgetAdapters } from './runtime.js'

type PageCtx = Parameters<typeof loadForPage>[0]

/** Sidebar page handlers for the Freefall setup page. */
export const pages = {
  'freefall-setup': {
    async getSettings(_params: unknown, ctx: PageCtx) {
      return { value: await loadForPage(ctx) }
    },
    async saveSettings(params: unknown, ctx: PageCtx) {
      const value = validate(params)
      await persist(ctx.host.storage as Parameters<typeof persist>[0], value)
      forgetAdapters()
      return { notice: '已保存，下次启动适配器生效' }
    },
    async testConnection(_params: unknown, ctx: PageCtx) {
      return { notice: await probeDesktop(await loadForPage(ctx)) }
    },
  },
}
