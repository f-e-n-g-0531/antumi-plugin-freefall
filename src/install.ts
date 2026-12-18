import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'

const execute = promisify(execFile)

export function installation(exe?: string) {
  if (process.platform !== 'win32') throw Error('仅支持 Windows x64')
  const roots = [
    process.env.SCOOP,
    path.join(os.homedir(), 'scoop'),
    ...(process.env.PATH || '')
      .split(';')
      .filter((p) => /[\\/]shims[\\/]?$/i.test(p))
      .map((p) => path.dirname(p)),
  ]
    .filter((p): p is string => !!p)
    .map((p) => path.join(p, 'apps', 'freefall', 'current'))
  roots.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Freefall'))
  if (exe) {
    if (!path.isAbsolute(exe)) throw Error('请使用 Freefall 的安装目录或可执行文件绝对路径')
    const base = /\.(cmd|exe)$/i.test(exe) ? path.dirname(exe) : exe
    roots.splice(
      0,
      roots.length,
      path.basename(base).toLowerCase() === 'bin' ? path.dirname(base) : base,
    )
  }
  const root = roots.find((r) => existsSync(path.join(r, 'bin/freefall-windows.exe')))
  if (!root) throw Error('未找到 Freefall Windows 0.3.0 客户端')
  const python = path.join(root, 'brain/python/python.exe')
  // Prefer the adapter bundled with this plugin; fall back to the legacy
  // ~/.config/freefall/antumi.py for installed copies built before 0.4.0.
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bundledBridge = path.join(here, 'adapter.py')
  const bridge = existsSync(bundledBridge)
    ? bundledBridge
    : path.join(os.homedir(), '.config/freefall/antumi.py')
  const lib = path.join(root, 'brain/python/Lib/site-packages/freefall/__init__.py')
  const version = existsSync(lib)
    ? readFileSync(lib, 'utf8').match(/^__version__\s*=\s*["']([^"']+)/m)?.[1]
    : undefined
  if (version !== '0.3.0')
    throw Error('检测到 Freefall ' + (version || '未知版本') + '，本插件仅验证了 0.3.0')
  const site = path.join(root, 'brain/python/Lib/site-packages')
  return { python, site, bridge, version, root }
}

export async function verifyWindowsClient(exe?: string) {
  const { root, version } = installation(exe)
  const { stdout, stderr } = await execute(path.join(root, 'bin/freefall-windows.exe'), ['--help'], {
    windowsHide: true,
    timeout: 5000,
  }).catch((e) => {
    if (e.code === 2) return e
    throw e
  })
  if (!['--private', '--text', '--mode', 'background'].every((x) => (stdout + stderr).includes(x)))
    throw Error('Windows 客户端不支持单应用后台控制')
  return { root, version }
}

