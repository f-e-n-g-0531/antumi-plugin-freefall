import { Desktop } from '../freefall.js'
import type { ConfigValue } from '../config/store.js'

/** Build a submit-path engine from resolved configuration. */
export function createDesktop(config: ConfigValue): Desktop {
  return new Desktop(config.freefallExe || undefined, config.freefallConfig || undefined, config.freefallEndpoint || undefined)
}

/** Throw-away engine used by the page connection test. */
export async function probeDesktop(config: ConfigValue): Promise<string> {
  const engine = createDesktop(config)
  try {
    return await engine.start()
  } finally {
    await engine.stop().catch(() => {})
  }
}
