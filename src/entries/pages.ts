import { PluginError } from '@antumi/plugin-sdk'
import { loadForPage, persist, validate } from '../config/store.js'
import { probeDesktop } from '../backend/desktop.js'
import { forgetAdapters } from './runtime.js'
import { withProfileSave, writeProfile } from '../config/profile.js'

type PageCtx = Parameters<typeof loadForPage>[0]

/** Handlers for the Freefall plugin settings dialog. */
export const pages = {
  'freefall-setup': {
    async getSettings(_params: unknown, ctx: PageCtx) {
      try {
        return { value: await loadForPage(ctx) }
      } catch {
        throw new PluginError('读取 Freefall 设置失败，请重试。')
      }
    },
    async saveSettings(params: unknown, ctx: PageCtx) {
      const value = validate(params)
      await withProfileSave(async () => {
        try {
          await persist(ctx.host.storage, value)
        } catch {
          throw new PluginError('无法确认 Antumi 设置已保存，MCP 本地配置未更新。请重新打开设置确认后重试。')
        }
        forgetAdapters()
        // The host write and profile rename have independent commit points.
        try {
          await writeProfile(value)
        } catch {
          throw new PluginError('Antumi 设置已保存，MCP 本地配置未更新。请检查本地配置目录并重新保存。')
        }
      })
      return { notice: '已保存，下次启动 MCP 服务时生效' }
    },
    async testConnection(params: unknown, ctx: PageCtx) {
      return { notice: await probeDesktop(params ? validate(params) : await loadForPage(ctx)) }
    },
  },
}
