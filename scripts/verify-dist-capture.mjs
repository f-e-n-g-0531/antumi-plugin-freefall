import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { execPath } from 'node:process'

// 与 src/windows.ts 相同的逻辑
const CAPTURE_BODY = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
  '$b = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)',
  '$g = [System.Drawing.Graphics]::FromImage($b)',
  '$g.CopyFromScreen($vs.Location, [System.Drawing.Point]::Empty, $b.Size)',
  '$b.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)',
  'Write-Output ($b.Width.ToString() + "x" + $b.Height.ToString())'
].join('; ')

const outPath = process.argv[2] ?? 'capture-test.png'
const safe = outPath.replace(/'/g, "''")
const script = "$OutPath = '" + safe + "'\n" + CAPTURE_BODY
const encoded = Buffer.from(script, 'utf16le').toString('base64')
const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded])
let out = ''
child.stdout.on('data', (d) => { out += d.toString() })
child.stderr.on('data', (d) => { process.stderr.write(d) })
child.on('close', async (code) => {
  const info = await stat(outPath).catch(() => null)
  console.log('code=' + code + ' size=' + out.trim() + ' bytes=' + (info ? info.size : 'MISSING'))
})
