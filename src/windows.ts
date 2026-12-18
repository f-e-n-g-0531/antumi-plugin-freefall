/**
 * Windows-only helpers behind the listWindows and capture commands:
 * Win32 window enumeration and PowerShell desktop capture.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)

export type WindowInfo = {
  hwnd: string
  pid: number
  processName: string
  minimized: boolean
  title: string
  rect: string
}

const ENUM_PS = [
  "Add-Type @'",
  'using System;',
  'using System.Text;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'public static class WE {',
  '    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);',
  '    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '    [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder t, int c);',
  '    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  '    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);',
  '    delegate bool EnumWindowsProc(IntPtr h, IntPtr l);',
  '    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }',
  '    public static List<string> Go() {',
  '        var res = new List<string>();',
  '        EnumWindows((h, l) => {',
  '            uint pid; GetWindowThreadProcessId(h, out pid);',
  '            var t = new StringBuilder(512); GetWindowText(h, t, 512);',
  '            RECT r; GetWindowRect(h, out r);',
  '            string name; try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return true; }',
  '            if (IsWindowVisible(h) && t.Length > 0)',
  '                res.Add(h.ToString("X") + "\t\t" + pid + "\t\t" + name + "\t\t" + r.L + "\t\t" + r.T + "\t\t" + r.R + "\t\t" + r.B + "\t\t" + t);',
  '            return true;',
  '        }, IntPtr.Zero);',
  '        return res;',
  '    }',
  '}',
  "'@",
  '[WE]::Go() | ForEach-Object { Write-Output $_ }',
].join('\n')

export async function listWindows(): Promise<WindowInfo[]> {
  if (process.platform !== 'win32')
    throw new Error('窗口枚举当前仅支持 Windows（macOS 支持在计划中，可用 liveObserve 获取屏幕画面）。')
  const res = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\n' + ENUM_PS,
    ],
    { timeout: 15000, windowsHide: true },
  )
  const out: WindowInfo[] = []
  for (const line of res.stdout.split('\n')) {
    const parts = line.trim().split('\t\t')
    if (parts.length < 8) continue
    const [hwnd, pid, processName, l, t, r2, b, title] = parts
    out.push({
      hwnd,
      pid: Number(pid),
      processName,
      minimized: Number(l) < -30000,
      title,
      rect: '(' + l + ',' + t + ')-(' + r2 + ',' + b + ')',
    })
  }
  return out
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

let captureSizeCache: { width: number; height: number } | undefined

export async function captureScreen(outPath: string): Promise<string> {
  if (process.platform !== 'win32')
    throw new Error('整屏截图命令当前仅支持 Windows（macOS 可用 liveObserve 获取屏幕画面）。')
  const safe = outPath.replace(/'/g, "''")
  const script = "$OutPath = '" + safe + "'\n" + CAPTURE_BODY
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const res = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { timeout: 20000, windowsHide: true },
  )
  const size = res.stdout.trim()
  const m = /^(\d+)x(\d+)$/.exec(size)
  if (m) captureSizeCache = { width: Number(m[1]), height: Number(m[2]) }
  return size
}

export function captureSize(): { width: number; height: number } | undefined {
  return captureSizeCache
}
