/** Install detection and version gate shared by the submit and live paths. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'

const execute = promisify(execFile)
export const SUPPORTED_FREEFALL_VERSIONS: readonly string[] = ['0.3.0', '0.3.1']

const LINUX_MESSAGE =
  'Linux 暂不支持：Freefall 的 Linux 客户端没有 brain 内置输入后端，插件无法注入输入。支持 Windows 与 macOS。'

export function installation(exe?: string) {
  if (process.platform === 'linux') throw Error(LINUX_MESSAGE)
  const roots: string[] = []
  if (process.platform === 'win32') {
    // Scoop roots: SCOOP and PATH shims point at the install root's apps/freefall/current.
    const scoopBases = [
      process.env.SCOOP || '',
      path.join(os.homedir(), 'scoop'),
      ...(process.env.PATH || '')
        .split(';')
        .filter((p) => /[\\/]shims[\\/]?$/i.test(p))
        .map((p) => path.dirname(p)),
    ].filter((p): p is string => !!p)
    roots.push(...scoopBases.map((p) => path.join(p, 'apps', 'freefall', 'current')))
    roots.push(path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Freefall'))
  } else {
    // macOS: app bundle layout, or a directory from the freefallExe setting.
    roots.push('/Applications/Freefall.app/Contents', process.env.FREEFALL_HOME || '')
  }
  if (exe) {
    if (!path.isAbsolute(exe)) throw Error('请使用 Freefall 的安装目录或可执行文件绝对路径')
    const base = /\.(cmd|exe)$/i.test(exe) ? path.dirname(exe) : exe
    roots.splice(
      0,
      roots.length,
      path.basename(base).toLowerCase() === 'bin' ? path.dirname(base) : base,
    )
  }
  const clientExe = process.platform === 'win32' ? 'bin/freefall-windows.exe' : 'bin/freefall'
  const root = roots.find((r) => r && existsSync(path.join(r, clientExe)))
  if (!root)
    throw Error(
      process.platform === 'win32'
        ? '未找到 Freefall Windows 客户端'
        : '未找到 Freefall macOS 客户端（默认找 /Applications/Freefall.app/Contents，可用 freefallExe 设置指定安装目录）',
    )
  const winPython = path.join(root, 'brain/python/python.exe')
  const macPython = path.join(root, 'brain/python/bin/python3')
  const python = existsSync(winPython) ? winPython : macPython
  if (!existsSync(python)) throw Error('Freefall 安装缺少内置 Python（brain/python）')
  const bridge = fileURLToPath(new URL('./adapter.py', import.meta.url))
  if (!existsSync(bridge)) throw Error('插件包缺少任务适配器，请重新安装插件')
  const siteWin = path.join(root, 'brain/python/Lib/site-packages')
  const siteMac = path.join(root, 'brain/python/lib/python3.13/site-packages')
  const site = existsSync(siteWin) ? siteWin : siteMac
  const lib = path.join(site, 'freefall/__init__.py')
  const version = existsSync(lib)
    ? readFileSync(lib, 'utf8').match(/^__version__[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1[ \t]*(?:#.*)?$/m)?.[2]
    : undefined
  if (!version || !SUPPORTED_FREEFALL_VERSIONS.includes(version))
    throw Error(`检测到 Freefall ${version || '未知版本'}，本插件仅支持 ${SUPPORTED_FREEFALL_VERSIONS.join('、')}`)
  return { python, site, bridge, version, root }
}

export async function verifyWindowsClient(exe?: string) {
  if (process.platform !== 'win32')
    throw Error(
      '单应用后台任务（submit）仅支持 Windows：freefall-windows.exe --private 是 Windows 专属能力。macOS 上请使用 live/drive 会话。',
    )
  const install = installation(exe)
  const { root } = install
  const { stdout, stderr } = await execute(path.join(root, 'bin/freefall-windows.exe'), ['--help'], {
    windowsHide: true,
    timeout: 5000,
  }).catch((e) => {
    if (e.code === 2) return e
    throw e
  })
  if (!['--private', '--text', '--mode', 'background'].every((x) => (stdout + stderr).includes(x)))
    throw Error('Windows 客户端不支持单应用后台控制')
  return install
}

