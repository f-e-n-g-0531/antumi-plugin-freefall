import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist',
  'plugin',
  'main.mjs',
)
const child = spawn(process.execPath, [entry], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })

let buf = ''
child.stdout.on('data', (d) => {
  buf += d.toString()
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.type === 'host' && msg.method === 'storage.get') {
      child.stdin.write(JSON.stringify({type:'hostResult', id:msg.id, result:{value:null}}) + '\n')
    } else if (msg.type === 'result' && msg.id === 'hs') {
      console.error('HANDSHAKE_OK ' + JSON.stringify(msg.result).slice(0, 200))
      // send command call
      const target = process.argv[2] ?? 'listWindows'
      const call = {
        type: 'call',
        id: 'cmd1',
        method: 'command',
        params: {
          id: target,
          args: { params: JSON.parse(process.argv[3] || '{}') },
          context: { locale: 'zh-CN', settings: {}, secrets: {}, dataDir: process.env.TEMP ?? '.' },
        },
      }
      child.stdin.write(JSON.stringify(call) + '\n')
    } else if (msg.type === 'result' && msg.id === 'cmd1') {
      console.log('COMMAND_RESULT ' + JSON.stringify(msg.result))
      child.kill()
      process.exit(0)
    } else if (msg.type === 'error' && msg.id === 'cmd1') {
      console.log('COMMAND_ERROR ' + JSON.stringify(msg.error))
      child.kill()
      process.exit(1)
    } else {
      console.error('MSG ' + JSON.stringify(msg).slice(0, 300))
    }
  }
})
child.stderr.on('data', (d) => {
  process.stderr.write('[plugin] ' + d)
})
child.on('close', (code) => {
  console.error('CLOSED code=' + code)
  process.exit(code ?? 1)
})

child.stdin.write(
  JSON.stringify({ type: 'call', id: 'hs', method: 'handshake', params: { protocolVersion: 1, features:['host-api'] } }) +
    '\n',
)
setTimeout(() => {
  console.error('TIMEOUT')
  child.kill()
  process.exit(2)
}, 30000)
