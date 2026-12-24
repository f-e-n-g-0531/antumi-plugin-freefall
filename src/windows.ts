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

// Opt-in only. Do not read a focused element's name, value or document text.
export async function focusInfo(pid: number) {
  const unavailable = { status: 'unchecked' }
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return unavailable
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName UIAutomationClient',
    '$e = [System.Windows.Automation.AutomationElement]::FocusedElement',
    `if ($null -eq $e -or $e.Current.ProcessId -ne ${pid}) { exit 1 }`,
    '$secret = $e.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsPasswordProperty, $true)',
    'if ($secret -isnot [bool]) { exit 1 }',
    'Write-Output ($e.Current.ControlType.ProgrammaticName + ":" + $secret)',
  ].join('; ')
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { timeout: 2500, windowsHide: true })
    const match = /^ControlType\.([A-Za-z]+):(True|False)$/.exec(stdout.trim())
    if (match) return { status: 'observed', pid, role: match[1], isPassword: match[2] === 'True' }
  } catch { /* An inaccessible or timed-out element is never reported as safe. */ }
  return unavailable
}

const CAPTURE_BODY = [
  "$ErrorActionPreference = 'Stop'",
  // Standalone diagnostics have no Freefall dependency or window mapping.
  // Do not write an unmasked file when a known private application is running.
  `function Assert-CapturePrivacy { if (Get-Process | Where-Object { $_.ProcessName -in @('1Password','1Password7','Bitwarden','KeePass','KeePassXC','Dashlane','LastPass','Proton Pass','ProtonPass','CredentialUIBroker','CredentialUI') }) { throw 'Private application detected' } }`,
  'Assert-CapturePrivacy',
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
  '$b = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)',
  '$g = [System.Drawing.Graphics]::FromImage($b)',
  '$g.CopyFromScreen($vs.Location, [System.Drawing.Point]::Empty, $b.Size)',
  'Assert-CapturePrivacy',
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
