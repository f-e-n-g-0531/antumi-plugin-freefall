import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fixture, hostCall } from './verify-control-fixture.mjs'

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'))
const redirects = { runTask: 'submit', taskStatus: 'status', listTasks: 'tasks', stopFreefall: 'stop',
  liveStart: 'liveStart', liveStop: 'liveStop', liveStatus: 'liveStatus', liveAct: 'liveAct',
  liveMode: 'liveMode', liveObserve: 'liveObserve', liveFrame: 'liveFrame' }
assert.deepEqual(manifest.contributes.commands.map(c => c.id).sort(),
  [...Object.keys(redirects), 'listWindows', 'capture', 'startFreefall'].sort())

const state = fixture('host')
const pids = new Set()
for (const [id, tool] of Object.entries(redirects)) {
  const result = await hostCall(state, id, { app: 'Editor', pid: 123, text: 'fixture', id: 1, lines: ['click 5 5'] })
  assert.equal(result.type, 'error', JSON.stringify(result))
  assert.match(result.error.message, new RegExp('同一 freefall_control MCP 会话中调用 ' + tool + '。'))
  pids.add(result.pid)
}
assert.ok(pids.size >= 2, 'expected isolated host processes')
assert.deepEqual(state.events().map(({ event }) => event), Object.keys(redirects).map(() => 'host'))
console.log('PASS all 11 lifecycle commands give MCP tool guidance and launch no backend across host processes')

const win = await hostCall(state, 'listWindows')
assert.match(win.result.notice, /Editor pid=123 Fixture Window/)
const capture = await hostCall(state, 'capture')
assert.match(capture.result.notice, /截图完成.*16x16/)
const probe = await hostCall(state, 'startFreefall')
assert.match(probe.result.notice, /连接诊断通过.*同一 freefall_control MCP 会话/)
const events = state.events().slice(Object.keys(redirects).length)
assert.deepEqual(events.map(({ event }) => event), [
  'host', 'windows', 'host', 'capture', 'host', 'help', 'adapter-spawn', 'adapter-close',
])
assert.notEqual(events.at(-1).pid, probe.pid)
console.log('PASS all 14 command IDs, isolated window and capture diagnostics, adapter opens and closes within diagnostic')
