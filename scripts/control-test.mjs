import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { execFileSync, spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(path.join(tmpdir(), 'ff-control-'))
const out = path.join(dir, 'result.txt')
const exe = path.join(dir, 'FfControlProbe.exe')
execFileSync(
  path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
  ['/nologo', '/target:winexe', '/out:' + exe, path.resolve('scripts/ControlProbe.cs')],
  { windowsHide: true },
)
const client = new Client({ name: 'control-test', version: '1.0.0' })
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args })
  const text = result.content[0].text
  if (result.isError) throw Error(text)
  return JSON.parse(text)
}
let probe
try {
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ['dist/plugin/mcp.mjs'] }),
  )
  console.log((await client.listTools()).tools.map((x) => x.name))
  assert.deepEqual(await call('tasks'), [])
  console.log(await call('start'), await call('start'))
  await assert.rejects(call('submit', { app: 'FfControlProbe', text: 'check' }), /未找到/)
  probe = spawn(exe, [out], { windowsHide: true })
  await wait(800)
  const windows = await call('windows')
  const target = windows.find((w) => w.pid === probe.pid)
  assert.equal(target?.processName, 'FfControlProbe')
  const task = {
    app: target.processName,
    pid: probe.pid,
    seconds: 45,
    text: 'In the test window only, fill the empty textbox with Freefall123, click Apply once and finish when Applied Freefall123 is visible.',
  }
  await assert.rejects(call('submit', { ...task, pid: 1 }), /PID/)
  async function finish(id) {
    for (let i = 0; i < 85; i++) {
      const state = await call('status', { id })
      if (state.state !== 'running') {
        console.log(state.state, state.output?.slice(-350))
        return state
      }
      await wait(1000)
    }
    throw Error('Timeout')
  }
  const dry = await call('submit', task)
  assert.equal(dry.mode, 'dry-run')
  assert.equal((await finish(dry.id)).state, 'returned')
  assert.equal(existsSync(out), false)
  const bg = await call('submit', { ...task, mode: 'background' })
  assert.equal((await finish(bg.id)).state, 'returned')
  assert.equal(readFileSync(out, 'utf8'), 'Applied Freefall123')
  console.log('Verified', readFileSync(out, 'utf8'))
  const cancel = await call('submit', { ...task, text: 'Read the label only.' })
  await wait(800)
  console.log(await call('stop'))
  assert.equal((await finish(cancel.id)).state, 'cancelled')
  console.log(await call('tasks'))
} finally {
  if (probe?.exitCode === null) probe.kill()
  await client.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
