import { PluginError } from '@antumi/plugin-sdk'
import { Desktop } from '../freefall.js'
import { LiveDrive } from '../live.js'
import { resolveEffective, type ResolvedContext } from '../config/store.js'

/** Process-wide engines; each command process handles few calls. */
const adapters = new Map<string, Desktop>()
let live: LiveDrive | undefined

/** One submit-path engine per configuration identity per process. */
export async function adapterFor(ctx: ResolvedContext): Promise<Desktop> {
  const config = await resolveEffective(ctx)
  const key = [config.freefallExe, config.freefallConfig, config.freefallEndpoint].join('\u0000')
  let engine = adapters.get(key)
  if (!engine) {
    engine = new Desktop(config.freefallExe || undefined, config.freefallConfig || undefined, config.freefallEndpoint || undefined)
    adapters.set(key, engine)
  }
  return engine
}

/** Drop cached engines so the next call rebuilds from fresh settings. */
export function forgetAdapters(): void {
  for (const engine of adapters.values()) void engine.stop()
  adapters.clear()
}

export function liveSession(exe?: string): LiveDrive {
  return (live ??= new LiveDrive(exe))
}

export function stopAll(): void {
  forgetAdapters()
  void live?.stop()
  live = undefined
}

/** Wrap a backend call into a bounded command notice result. */
export async function notice(fn: () => Promise<string>) {
  try {
    return { notice: (await fn()).slice(0, 500) }
  } catch (e) {
    throw new PluginError((e instanceof Error ? e.message : String(e)).slice(0, 300))
  }
}
