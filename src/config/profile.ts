import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { validate, type ConfigValue } from './store.js'

// The standalone MCP process has no Antumi storage handle. Export only the three
// validated settings on an explicit settings save, never on load or test.
const directory = path.join(homedir(), '.config', 'freefall')
const file = path.join(directory, 'antumi-settings.json')

export async function writeProfile(settings: ConfigValue) {
  const data = JSON.stringify(validate(settings))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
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
