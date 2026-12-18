import { PluginError } from '@antumi/plugin-sdk'

/** One user-adjustable Freefall configuration value. */
export type ConfigValue = {
  freefallExe?: string
  freefallConfig?: string
  freefallEndpoint?: string
}

export type SettingsLike = Record<string, unknown>

export type StorageLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type ResolvedContext = {
  settings: SettingsLike
  host: { storage: StorageLike }
}

const STORE_KEY = 'config'

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const normalize = (value: unknown): ConfigValue => {
  const raw = (value ?? {}) as Record<string, unknown>
  return {
    freefallExe: text(raw['freefallExe']),
    freefallConfig: text(raw['freefallConfig']),
    freefallEndpoint: text(raw['freefallEndpoint']),
  }
}

/**
 * Page-visible configuration: values saved through the sidebar page win,
 * declared plugin settings are the display fallback.
 */
export async function loadForPage(ctx: { settings: SettingsLike; host: { storage: StorageLike } }): Promise<ConfigValue> {
  const saved = normalize(await ctx.host.storage.get(STORE_KEY))
  const declared = normalize(ctx.settings)
  return {
    freefallExe: saved.freefallExe || declared.freefallExe,
    freefallConfig: saved.freefallConfig || declared.freefallConfig,
    freefallEndpoint: saved.freefallEndpoint || declared.freefallEndpoint,
  }
}

/**
 * Backend-facing configuration for one command invocation: page storage
 * first, declared settings as fallback; empty values stay empty so the
 * backend applies its own defaults.
 */
export async function resolveEffective(ctx: ResolvedContext): Promise<ConfigValue> {
  try {
    const saved = normalize(await ctx.host.storage.get(STORE_KEY))
    if (saved.freefallExe || saved.freefallConfig || saved.freefallEndpoint) return saved
  } catch {
    // storage unavailable in this host: declared settings still work
  }
  return normalize(ctx.settings)
}

export function validate(input: unknown): ConfigValue {
  const value = normalize(input)
  if (value.freefallEndpoint && !/^https:\/\//i.test(value.freefallEndpoint))
    throw new PluginError('模型服务端点必须是 https:// 地址')
  return value
}

export async function persist(storage: StorageLike, value: ConfigValue): Promise<void> {
  await storage.set(STORE_KEY, value)
}
