import { spawn } from 'node:child_process'
const PS = `Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class WE {
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder t, int c);
    [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, StringBuilder t, int c);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    public static List<string> Go() {
        var res = new List<string>();
        EnumWindows((h, l) => {
            uint pid; GetWindowThreadProcessId(h, out pid);
            var t = new StringBuilder(512); GetWindowText(h, t, 512);
            var c = new StringBuilder(256); GetClassName(h, c, 256);
            RECT r; GetWindowRect(h, out r);
            if (IsWindowVisible(h) && t.Length > 0 && (r.R - r.L) > 0 && (r.B - r.T) > 0)
                res.Add(h.ToString("X") + "\t\t" + pid + "\t\t" + c + "\t\t" + r.L + "\t\t" + r.T + "\t\t" + r.R + "\t\t" + r.B + "\t\t" + t);
            return true;
        }, IntPtr.Zero);
        return res;
    }
}
'@
[WE]::Go() | ForEach-Object { Write-Output $_ }`
const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS])
let out = ''
child.stdout.on('data', (d) => { out += d.toString() })
child.stderr.on('data', (d) => { process.stderr.write(d) })
child.on('close', (code) => {
  const lines = out.split('\n').filter((l) => l.trim() !== '')
  console.error('lines=' + lines.length + ' code=' + code)
  for (const l of lines.slice(0, 15)) console.log(l.slice(0, 160))
})
