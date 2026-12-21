import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { unzipSync, strFromU8 } from 'fflate'
import pkg from '../package.json' with { type: 'json' }

// Check the packaged manifest, since the SDK normalizes it during build.
const archive = unzipSync(await readFile(`dist/${pkg.name}-${pkg.version}.zip`))
const { contributes } = JSON.parse(strFromU8(archive['manifest.json']))
assert.deepEqual(contributes.pages.map(p => [p.id, p.placement]), [['freefall-setup', 'settings']])
assert.equal(contributes.settings?.length ?? 0, 0, 'Avoid a second form in the settings dialog')
const html = strFromU8(archive[contributes.pages[0].entry])
for (const key of ['freefallExe', 'freefallConfig', 'freefallEndpoint', 'save', 'test']) {
  assert.equal(html.split(`id="${key}"`).length, 2, key)
}
console.log('Packaged settings page OK, no sidebar entry')

// Simulates the Antumi host speaking the plugin protocol to dist/plugin/main.mjs:
// one handshake + one page call per process, host storage served in-memory.
const storage = new Map()
const home = await mkdtemp(path.join(tmpdir(), 'ff-profile-'))
const env = {...process.env, HOME:home, USERPROFILE:home}
const missing = path.join(home,'missing')
const config = path.join(home,'config.toml')
const scenarios = [
  {
    id: 'save',
    params: { freefallEndpoint: 'https://example.invalid', freefallExe: missing, freefallConfig: config },
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: home },
  },
  {
    id: 'load',
    params: {},
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: home },
  },
  {
    id: 'reject-http-endpoint',
    params: { freefallEndpoint: 'http://insecure.example' },
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: home },
  },
  {
    id: 'reject-credentials',
    params: { freefallEndpoint: 'https://user@example.invalid' },
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: home },
  },
]

async function verify(scenario) {
  const child = spawn(process.execPath, ['--disallow-code-generation-from-strings', 'dist/plugin/main.mjs'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const rl = createInterface({ input: child.stdout })
  const send = (message) => child.stdin.write(JSON.stringify(message) + String.fromCharCode(10))
  const waitAnswer = (id, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout: ' + label)), 20000)
      const on = (line) => {
        let message
        try {
          message = JSON.parse(line)
        } catch {
          return
        }
        if (message.type === 'host') {
          let result = {}
          if (message.method === 'storage.get') result = { value: storage.get(message.params.key) ?? null }
          if (message.method === 'storage.set') {
            storage.set(message.params.key, message.params.value)
            result = {}
          }
          send({ type: 'hostResult', id: message.id, result })
          return
        }
        if ((message.type === 'result' || message.type === 'error') && message.id === id) {
          clearTimeout(timer)
          rl.off('line', on)
          resolve(message)
        }
      }
      rl.on('line', on)
    })
  const call = async (id, method, params) => {
    const pending = waitAnswer(id, method)
    send({ type: 'call', id, method, params })
    return pending
  }
  try {
  assert.equal((await call('h1', 'handshake', { protocolVersion: 1, features: ['host-api'] })).type,'result')
  const isSave = scenario.id !== 'load'
  const params = {
    page: 'freefall-setup',
    method: isSave ? 'saveSettings' : 'getSettings',
    params: scenario.params,
    context: scenario.ctx,
  }
  const answer = await call(scenario.id, 'page', params)
  if (scenario.id.startsWith('reject')) {
    assert.equal(answer.type,'error')
    assert.match(JSON.stringify(answer.error), /https/)
  } else {
    assert.equal(answer.type,'result', JSON.stringify(answer.error))
    if (!isSave) assert.deepEqual(answer.result.result.value, expected)
  }
  console.log(scenario.id, 'OK')
  } finally { child.kill() }
}
const expected = scenarios[0].params
const client = new Client({name:'settings-test', version:'1'})
try {
  for (const scenario of scenarios) await verify(scenario)
  const file = path.join(home, '.config', 'freefall', 'antumi-settings.json')
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')), expected)
  await client.connect(new StdioClientTransport({command:process.execPath,args:['dist/plugin/mcp.mjs'],env}))
  const result = await client.callTool({name:'liveStart', arguments:{}})
  assert.equal(result.isError,true)
  assert.match(result.content[0].text,/未找到 Freefall|Linux 暂不支持/)
  console.log('isolated MCP settings OK')
} finally {
  await client.close()
  await rm(home,{recursive:true,force:true,maxRetries:3})
}
