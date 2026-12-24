import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { PluginError } from '@antumi/plugin-sdk'
import { validate, type ConfigValue } from './store.js'

// The standalone MCP process has no Antumi storage handle. Export only the three
// validated settings on an explicit settings save, never on load or test.
const directory = path.join(homedir(), '.config', 'freefall')
const file = path.join(directory, 'antumi-settings.json')
const temporaryName = /^antumi-settings\.json\.(save|tmp)-([1-9]\d{0,9})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** Exclude overlapping saves from other page processes sharing this profile. */
export async function withProfileSave<T>(save: () => Promise<T>): Promise<T> {
  const reservation = path.basename(file) + '.save-' + process.pid + '-' + randomUUID()
  const reservationPath = path.join(directory, reservation)
  let created = false
  try {
    let entries: string[]
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const marker = await open(reservationPath, 'wx', 0o600)
      created = true
      await marker.close()
      // Publish before listing. If both attempts see each other, both can retry.
      entries = await readdir(directory)
    } catch {
      throw new PluginError('无法准备 MCP 本地配置，Antumi 设置未写入。请检查本地配置目录后重试。')
    }
    for (const entry of entries) {
      if (entry === reservation) continue
      const owner = temporaryName.exec(entry)
      if (!owner || Number(owner[2]) > 0x7fffffff) continue
      try {
        process.kill(Number(owner[2]), 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          await unlink(path.join(directory, entry)).catch(() => {})
          continue
        }
      }
      if (owner[1] === 'save') {
        throw new PluginError('另一个 Freefall 设置保存正在进行，请稍后重新打开设置并重试。')
      }
    }
    return await save()
  } finally {
    if (created) await unlink(reservationPath).catch(() => {})
  }
}

export async function writeProfile(settings: ConfigValue) {
  const data = JSON.stringify(validate(settings))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp-' + process.pid + '-' + randomUUID()
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

export async function readProfile(): Promise<ConfigValue> {
  try {
    return validate(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw Error('无法读取 Freefall 本地配置，请在「设置 → 插件 → Freefall → 设置」中检查并重新保存')
  }
}
