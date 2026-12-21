import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { execFileSync, spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs'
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
const pair = process.argv.includes('--pair')
const baseline = process.argv.includes('--baseline')
const entry = baseline ? 'dist/review-original/mcp.mjs' : 'dist/plugin/mcp.mjs'
let probe
try {
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry] }),
  )
  console.log((await client.listTools()).tools.map((x) => x.name))
  assert.deepEqual(await call('tasks'), [])
  const live = pair || process.argv.includes('--live')
  if (!live) {
    console.log(await call('start'), await call('start'))
    await assert.rejects(call('submit', { app: 'FfControlProbe', text: 'check' }), /未找到/)
  }
  const options = pair ? [out, '--pair'] : live ? [out,'--live'] : [out]
  const secondary = process.argv.includes('--secondary')
  if (pair) {
    await call('liveStart')
    if (secondary) {
      const display = (await call('liveDisplay')).displays[1]
      assert.ok(display, 'Two displays required')
      options.push(String(display.left), String(display.top))
    }
  }
  probe = spawn(exe, options, { windowsHide: !live })
  await wait(800)
  const windows = await call('windows')
  const target = windows.find((w) => w.pid === probe.pid)
  assert.equal(target?.processName, 'FfControlProbe')
  if (pair) {
    const targets = windows.filter(w => w.pid === probe.pid).sort((a,b) => a.title.localeCompare(b.title))
    assert.equal(targets.length, 2)
    if (!baseline) {
      const filtered = await call('windows', {pid:probe.pid, title:'test b'})
      assert.equal(filtered.length, 1)
      assert.equal(filtered[0].hwnd, targets[1].hwnd)
    }
    const times = []
    for (let i = 0; i < 6; i++) {
      const index = i % 2
      const window = targets[index]
      if (secondary) await call('liveDisplay', {index:index+1})
      const {geometry:g, frameSeq} = await call('liveObserve')
      const [left,top] = window.rect.match(/-?\d+/g).map(Number)
      const point = (dx,dy) => [
        Math.floor((left + dx - g.left) * g.frameWidth / g.width),
        Math.floor((top + dy - g.top) * g.frameHeight / g.height),
      ].join(' ')
      const act = (lines, hwnd = window.hwnd) => call('liveAct', {
        lines, targetPid:probe.pid, mode:'drive', settleMs:100,
        ...(!baseline && {targetHwnd:hwnd}),
      })
      const file = index ? out+'.b' : out
      const value = 'Control' + i
      const start = performance.now()
      const result = await act(['click '+point(103,82), 'wait 100', 'press ctrl+a', 'type "'+value+'"', 'click '+point(103,150)])
      assert.ok(result.ok && result.frameSeq > frameSeq, JSON.stringify(result))
      const frame = await client.callTool({name:'liveFrame', arguments:{}})
      assert.ok(frame.content.some(c => c.type === 'image' && c.data.length > 100))
      assert.equal(readFileSync(file+'.keys','utf8'), 'A'.repeat(Math.floor(i/2)+1))
      assert.equal(readFileSync(file, 'utf8'), 'Applied '+value)
      times.push(Number((performance.now()-start).toFixed(2)))
      if (!baseline) {
        assert.ok((await call('windows',{pid:probe.pid})).find(w=>w.hwnd === window.hwnd)?.foreground)
        const wrong = targets[1-index].hwnd
        for (const line of ['type "blocked"', 'click '+point(103,150)]) {
          const blocked = await act([line], wrong)
          assert.equal(blocked.reason,'target_changed',JSON.stringify(blocked))
          assert.equal(blocked.completed,0)
        }
      }
      if (i < 2) {
        const pad = point(275,150)
        const gestures = await act(['drag '+pad+' '+point(440,150),'scroll '+pad+' 0 80'])
        assert.ok(gestures.ok, JSON.stringify(gestures))
        assert.equal(readFileSync(file+'.drag','utf8'),'drag')
        assert.equal(readFileSync(file+'.wheel','utf8'),'down')
      }
    }
    const ordered = times.toSorted((a,b) => a-b)
    console.log(JSON.stringify({entry,secondary,times,median:(ordered[2]+ordered[3])/2}))
    await call('liveStop')
  } else if (live) {
    console.log(target)
    await call('liveStart')
    try {
      const { geometry: g } = await call('liveObserve')
      const [left, top] = target.rect.match(/-?\d+/g).map(Number)
      const x = Math.floor((left + 103 - g.left) * g.frameWidth / g.width)
      const y = (offset) => Math.floor((top + offset - g.top) * g.frameHeight / g.height)
      const input = 'click ' + x + ' ' + y(82)
      const apply = 'click ' + x + ' ' + y(150)
      const act = (lines,mode='drive') => call('liveAct',{targetPid:probe.pid,mode,lines,settleMs:100})
      assert.ok((await act([input, 'type "Simulated"', apply], 'dry-run')).ok)
      assert.equal(existsSync(out), false)
      await call('liveRecord', {
        region: { x: x - 18, y: y(82) - 10, width: 128, height: 70 },
        seconds: 5, fps: 12,
      })
      const first = await act([input, 'wait 450', 'type "Demo123"'])
      assert.ok(first.ok, JSON.stringify(first))
      const t = Date.now()
      const confirmation = await act(['press enter'])
      console.log('Enter', confirmation, Date.now() - t, 'ms')
      assert.equal(confirmation.reason, 'confirmation_required')
      assert.ok(Date.now() - t < 6000)
      assert.equal(existsSync(out), false)
      const last = await act([apply])
      assert.ok(last.ok, JSON.stringify(last))
      assert.equal(readFileSync(out,'utf8'), 'Applied Demo123')
      let recording = await call('liveRecording', {stop:true})
      for (let i = 0; i < 30 && recording.state !== 'done'; i++) {
        await wait(100)
        recording = await call('liveRecording')
      }
      assert.equal(recording.state, 'done', recording.error)
      try {
        assert.ok(recording.frames > 1)
        assert.equal(readFileSync(recording.path).subarray(0,3).toString(), 'GIF')
      } finally { unlinkSync(recording.path) }
      console.log('Verified guarded drive input and recovery')
      assert.ok((await act(['press escape'])).ok)
      unlinkSync(out)
      const interrupt = await act(['hold escape','wait 300','release escape',apply])
      assert.equal(interrupt.reason, 'user_interrupted', JSON.stringify(interrupt))
      assert.equal(existsSync(out),false)
      assert.ok((await act([apply])).ok)
      assert.equal(readFileSync(out,'utf8'),'Applied Demo123')
      unlinkSync(out)
      console.log('Escape interrupted input, released the key and allowed recovery')
      const pending = act(['wait 1200', apply]).catch(() => null)
      await wait(120)
      await call('liveStop')
      assert.ok(!(await pending)?.ok)
      await wait(1250)
      assert.equal(existsSync(out),false)
      console.log('No delayed click after stop')
    } finally {
      await call('liveStop')
    }
  } else {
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
  }
} finally {
  if (probe?.exitCode === null) probe.kill()
  await client.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
