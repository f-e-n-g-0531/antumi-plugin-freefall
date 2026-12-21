import { loadForPage, persist, validate } from '../config/store.js'
import { probeDesktop } from '../backend/desktop.js'
import { forgetAdapters } from './runtime.js'
import { writeProfile } from '../config/profile.js'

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
      await writeProfile(await loadForPage(ctx))
      forgetAdapters()
      return { notice: '已保存，下次启动 MCP 服务时生效' }
    },
    async testConnection(params: unknown, ctx: PageCtx) {
      return { notice: await probeDesktop(params ? validate(params) : await loadForPage(ctx)) }
    },
  },
}
