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
 * Keep the existing storage key when moving the page into Settings.
 * Honor legacy fields if supplied by the host.
 */
export async function loadForPage(ctx: { settings: SettingsLike; host: { storage: StorageLike } }): Promise<ConfigValue> {
  const saved = (await ctx.host.storage.get(STORE_KEY) ?? {}) as SettingsLike
  const field = (key: keyof ConfigValue) =>
    Object.hasOwn(saved, key) && typeof saved[key] === 'string' ? text(saved[key]) : text(ctx.settings?.[key])
  return {
    freefallExe: field('freefallExe'),
    freefallConfig: field('freefallConfig'),
    freefallEndpoint: field('freefallEndpoint'),
  }
}

/**
 * Backend-facing configuration for one command invocation: page storage
 * first, declared settings as fallback; empty values stay empty so the
 * backend applies its own defaults.
 */
export async function resolveEffective(ctx: ResolvedContext): Promise<ConfigValue> {
  try {
    return await loadForPage(ctx)
  } catch {
    // storage unavailable in this host: declared settings still work
  }
  return normalize(ctx.settings)
}

export function validate(input: unknown): ConfigValue {
  const value = normalize(input)
  if (value.freefallEndpoint) {
    try {
      const u = new URL(value.freefallEndpoint)
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash ||
          !/^https:\/\/[^/\\\s]/i.test(value.freefallEndpoint)) throw Error()
    } catch {
      throw new PluginError('模型服务端点必须是无凭据、查询参数和锚点的 https:// 地址')
    }
  }
  return value
}

export async function persist(storage: StorageLike, value: ConfigValue): Promise<void> {
  await storage.set(STORE_KEY, value)
}
