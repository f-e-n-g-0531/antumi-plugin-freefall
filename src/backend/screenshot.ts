import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { captureScreen } from '../windows.js'

/** Capture the whole desktop into the plugin data dir and report the size. */
export async function captureToDataDir(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  const outPath = path.join(dataDir, 'capture-' + Date.now() + '.png')
  const size = await captureScreen(outPath)
  return '截图完成 ' + outPath + '（' + size + '）'
}
