import { mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { captureScreen } from '../windows.js'

/** Capture the whole desktop into the plugin data dir and report the size. */
export async function captureToDataDir(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  const base = path.join(dataDir, 'capture-' + Date.now())
  for (let index = 0; ; index++) {
    const outPath = base + (index ? '-' + index : '') + '.png'
    const file = await open(outPath, 'wx').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
      return undefined
    })
    if (!file) continue
    try {
      // System.Drawing opens the reserved path itself.
      await file.close()
      const size = await captureScreen(outPath)
      return '截图完成 ' + outPath + '（' + size + '）。整屏可能包含多个显示器，操作坐标以 liveFrame 为准。'
    } catch (error) {
      await unlink(outPath).catch(() => {})
      throw error
    }
  }
}
