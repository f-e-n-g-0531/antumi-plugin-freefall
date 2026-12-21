/**
 * Windows-only helpers behind the listWindows and capture commands:
 * Win32 window enumeration and PowerShell desktop capture.
 */
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { installation } from './install.js'
import { promisify } from 'node:util'
const run = promisify(execFile)

export type WindowInfo = {
  hwnd: string
  pid: number
  processName: string
  minimized: boolean
  foreground: boolean
  title: string
  rect: string
}

/** No frame capture or model startup is needed for standalone discovery. */
export async function listWindows(exe?: string): Promise<WindowInfo[]> {
  if (process.platform !== 'win32') throw Error('窗口枚举仅支持 Windows。macOS 可用 liveFrame。')
  const { python } = installation(exe)
  const helper = fileURLToPath(new URL('./live_windows.py', import.meta.url))
  const { stdout } = await run(python, ['-I', '-B', '-S', helper], {
    timeout: 5000, windowsHide: true, maxBuffer: 4 << 20,
  })
  return JSON.parse(stdout)
}

const CAPTURE_BODY = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
  '$b = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)',
  '$g = [System.Drawing.Graphics]::FromImage($b)',
  '$g.CopyFromScreen($vs.Location, [System.Drawing.Point]::Empty, $b.Size)',
  '$b.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)',
  'Write-Output ($b.Width.ToString() + "x" + $b.Height.ToString())',
].join('; ')

export async function captureScreen(outPath: string): Promise<string> {
  if (process.platform !== 'win32')
    throw new Error('整屏截图命令当前仅支持 Windows（macOS 可用 liveFrame 获取屏幕画面）。')
  const safe = outPath.replace(/'/g, "''")
  const script = "$OutPath = '" + safe + "'\n" + CAPTURE_BODY
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const res = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { timeout: 20000, windowsHide: true },
  )
  return res.stdout.trim()
}
