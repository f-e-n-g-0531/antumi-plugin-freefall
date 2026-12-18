import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// Simulates the Antumi host speaking the plugin protocol to dist/plugin/main.mjs:
// one handshake + one page call per process, host storage served in-memory.
const storage = new Map()
const scenarios = [
  {
    id: 'save',
    params: { freefallEndpoint: 'https://example.invalid', freefallExe: 'D:/fake/exe' },
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: 'D:/tmp/ff-a' },
  },
  {
    id: 'load',
    params: {},
    ctx: { settings: { freefallExe: 'from-settings-path' }, secrets: {}, locale: 'zh-CN', dataDir: 'D:/tmp/ff-b' },
  },
  {
    id: 'reject-http-endpoint',
    params: { freefallEndpoint: 'http://insecure.example' },
    ctx: { settings: {}, secrets: {}, locale: 'zh-CN', dataDir: 'D:/tmp/ff-c' },
  },
]

for (const scenario of scenarios) {
  const child = spawn(process.execPath, ['dist/plugin/main.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] })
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
  await call('h1', 'handshake', { protocolVersion: 1, features: ['host-api'] })
  const isSave = scenario.id !== 'load'
  const params = {
    page: 'freefall-setup',
    method: isSave ? 'saveSettings' : 'getSettings',
    params: scenario.params,
    context: scenario.ctx,
  }
  const answer = await call(scenario.id, 'page', params)
  console.log(scenario.id + ':', JSON.stringify(answer.result ?? answer.error))
  child.kill()
}
process.exit(0)
