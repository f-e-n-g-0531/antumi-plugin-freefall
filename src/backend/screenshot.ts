import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { captureScreen, captureSize } from '../windows.js'

/** Capture the whole desktop into the plugin data dir and report the size. */
export async function captureToDataDir(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  const outPath = path.join(dataDir, 'capture-' + Date.now() + '.png')
  const size = await captureScreen(outPath)
  const scaled = captureSize()
  const hint = scaled
    ? ' 坐标换算：截图宽 ' + Math.max(scaled.width, scaled.height) + ' 对应 live 坐标 1280，scale=' + (1280 / Math.max(scaled.width, scaled.height)).toFixed(4)
    : ''
  return '截图完成 ' + outPath + '（' + size + '）' + hint
}
