import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fixture, hostCall } from './verify-control-fixture.mjs'

async function withMcp(state, test) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: state.args('mcp'), env: state.env, stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr.on('data', (data) => { stderr += data })
  const client = new Client({ name: 'verify-control', version: '1.0.0' })
  try {
    await client.connect(transport, { timeout: 10_000 })
    await test(client, async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 10_000 })
      if (result.isError) throw new Error(result.content[0]?.text)
      return JSON.parse(result.content.find(c => c.type === 'text').text)
    })
  } catch (error) {
    if (stderr) console.error(stderr)
    throw error
  } finally {
    await client.close()
  }
}

const task = { app: 'Editor.exe', mode: 'background', text: 'hold fixture', seconds: 17 }
async function verifySupported(version) {
  const state = fixture('mcp', undefined, version)
  const diagnostic = await hostCall(fixture('probe', undefined, version), 'startFreefall')
  assert.ok(diagnostic.result.notice.startsWith(`Freefall ${version} 本地适配器连接诊断通过`))
  await withMcp(state, (client, call) => verifyTools(state, client, call, version))
  console.log('PASS supported Freefall', version)
}

async function verifyTools(state, client, call, version) {
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
    'windows', 'start', 'submit', 'tasks', 'status', 'liveStart', 'liveAct', 'liveDisplay', 'liveObserve',
    'liveFrame', 'liveCapture', 'liveRecord', 'liveRecording', 'liveMode', 'liveStatus', 'liveStop', 'stop',
  ].sort())
  assert.ok((await call('start')).startsWith(`Freefall ${version} 适配器就绪`))
  assert.equal(await call('start'), `Freefall ${version} 适配器已运行。启动时 TOML 静态预检通过，未验证凭据或模型服务`)
  const item = await call('submit', task)
  assert.equal(item.state, 'running')
  assert.equal((await call('status', { id: item.id })).state, 'running')
  assert.equal((await call('tasks'))[0].id, item.id)
  await assert.rejects(call('submit', task), /已有运行中的任务/)
  const hostStatus = await hostCall(state, 'taskStatus', { id: item.id })
  const hostStop = await hostCall(state, 'stopFreefall')
  assert.notEqual(hostStatus.pid, hostStop.pid)
  assert.equal(hostStatus.type, 'error')
  assert.equal(hostStop.type, 'error')
  assert.equal((await call('status', { id: item.id })).state, 'running')
  assert.deepEqual(state.events().filter(e => e.event === 'task').map(e => e.args), [
    { ...task, app: 'Editor', pid: 123 },
  ])
  assert.equal(state.events().filter(e => e.event === 'adapter-spawn').length, 1)
  assert.equal(state.events().filter(e => e.event === 'windows').length, 2)
  assert.match(await call('stop'), /已关闭/)
  assert.equal((await call('status', { id: item.id })).state, 'cancelled')
  assert.equal(state.events().filter(e => e.event === 'task-cancel').length, 1)
  assert.equal(state.events().filter(e => e.event === 'adapter-close').length, 1)
  const restarted = await call('submit', { app: 'Editor', pid: 123, text: 'finish fixture' })
  let status
  for (let i = 0; i < 50; i++) {
    status = await call('status', { id: restarted.id })
    if (status.state !== 'running') break
    await wait(20)
  }
  assert.equal(status.state, 'returned')
  assert.equal(status.output, 'fixture result')
  for (const reason of ['stuck', 'all_refused', 'no_change', 'confirmation_required', 'unexpected']) {
    const { id } = await call('submit', { ...task, text: 'fail:' + reason })
    for (let i = 0; i < 50; i++) {
      status = await call('status', { id })
      if (status.state !== 'running') break
      await wait(20)
    }
    assert.equal(status.state, 'error')
    assert.equal(status.reason, reason === 'unexpected' ? 'outcome_unknown' : reason)
    assert.ok(status.verifyBeforeRetry && !status.retryable && !status.output)
    if (reason !== 'unexpected') assert.equal(status.acknowledgedCommands, 1)
  }
  console.log('PASS status reason allowlist, no failure text or automatic replay')
  await call('stop')
  assert.equal(state.events().filter(e => e.event === 'adapter-spawn').length, 2)
  assert.equal((await call('windows', { pid: 123, title: 'Fixture' }))[0].hwnd, 'A')
  assert.deepEqual(await call('windows', { pid: 456 }), [])
  console.log('PASS same MCP adapter reuse, F4 two scan PID transfer, mutual exclusion, cancel, restart and completion')

  await call('liveStart')
  const before = await call('liveObserve')
  assert.ok(before.frameSeq)
  assert.deepEqual((await call('liveObserve', { focusPid: 123 })).focus,
    { status: 'observed', pid: 123, role: 'Edit', isPassword: true })
  const action = { lines: ['click 5 5'], verifyEffect: 'visual-change', effectTimeoutMs: 100,
    returnFrame: true, operationId: 'unique-test-id', coordinateContext: before.coordinateContext }
  const original = await call('liveAct', action)
  assert.ok(original.ok && original.effect.status === 'changed')
  const receipt = await client.callTool({ name: 'liveAct', arguments: action })
  assert.equal(receipt.content.length, 1)
  assert.equal(JSON.parse(receipt.content[0].text).replayed, true)
  await assert.rejects(call('liveAct', { ...action, lines: ['click 7 7'] }), /operationId/)
  await assert.rejects(call('liveAct', { lines: action.lines, effectTimeoutMs: 1 }), /verifyEffect/)
  assert.equal((await call('liveStatus')).mode, 'drive')
  const displays = await call('liveDisplay')
  assert.equal(displays.selected, 1)
  assert.equal((await call('windows'))[0].pid, 123)
  const first = state.events().length
  const warm = await call('submit', task)
  assert.equal(warm.state, 'running')
  assert.deepEqual(state.events().slice(first).filter(e => e.event.endsWith('windows')).map(e => e.event),
    ['live-windows', 'live-windows'])
  await call('stop')
  assert.equal((await call('status', { id: warm.id })).state, 'cancelled')
  console.log('PASS live submit checks twice without standalone window processes')
  const frame = await client.callTool({ name: 'liveFrame', arguments: {} })
  assert.equal(frame.content.find(c => c.type === 'image')?.mimeType, 'image/jpeg')
  const region = { x: 0, y: 0, width: 8, height: 8 }
  assert.equal((await call('liveCapture', { region })).geometry.display, '1')
  assert.equal((await call('liveRecord', { region })).state, 'recording')
  assert.equal((await call('liveRecording')).state, 'recording')
  assert.equal((await call('liveRecording', { stop: true })).state, 'encoding')
  assert.equal((await call('liveStatus')).running, true)
  assert.equal((await hostCall(state, 'liveStatus')).type, 'error')
  assert.equal((await hostCall(state, 'liveStop')).type, 'error')
  assert.equal((await call('liveStatus')).running, true)
  const out = await call('liveAct', { mode: 'dry-run', lines: ['click 5 5'], returnFrame: true })
  assert.ok(out.ok && out.frameSeq > before.frameSeq)
  assert.equal((await call('liveMode', { mode: 'dry-run' })).mode, 'dry-run')
  assert.match(await call('liveStop'), /输入释放已确认/)
  assert.equal((await call('liveStatus')).running, false)
  assert.equal(state.events().filter(e => e.event === 'live-spawn').length, 1)
  console.log('PASS all 17 registered MCP tools exercised with stand-ins, independent host processes leave live state intact')
}

for (const version of ['0.3.0', '0.3.1']) await verifySupported(version)
for (const version of ['0.2.9', '0.3.2', '0.3.1-rc.1', null]) {
  const state = fixture('unsupported', undefined, version)
  await withMcp(state, async (_, call) => {
    for (const name of ['liveStart', 'windows', 'start', 'submit']) {
      await assert.rejects(call(name, name === 'submit' ? task : {}), error =>
        error.message.includes(`检测到 Freefall ${version ?? '未知版本'}，本插件仅支持 0.3.0、0.3.1`))
    }
    assert.deepEqual(state.events().map(e => e.event), ['mcp'])
    assert.deepEqual(await call('tasks'), [])
    assert.equal((await call('liveStatus')).running, false)
  })
  console.log('PASS rejected before backend launch:', version ?? 'missing version file')
}

const original = { hwnd: 'A', pid: 123, processName: 'Editor', minimized: false }
for (const [name, next, message] of [
  ['replace', [{ ...original, pid: 456 }], /PID 已变化/],
  ['error', null, /fixture enumeration failed/],
]) {
  for (const live of [false, true]) {
    const state = fixture(name, [[original], next])
    await withMcp(state, async (_, call) => {
      if (live) await call('liveStart')
      await assert.rejects(call('submit', { ...task, pid: 123 }), message)
      assert.deepEqual(await call('tasks'), [])
      const events = state.events().map(e => e.event)
      assert.deepEqual(events.filter(e => e.endsWith('windows')), Array(2).fill(live ? 'live-windows' : 'windows'))
      assert.ok(!events.includes('task'))
      await call('stop')
      if (live) await call('liveStop')
    })
    console.log('PASS second scan rejects', name, 'with zero tool invocation, live:', live)
  }
}
