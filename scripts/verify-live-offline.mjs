import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { FakeChild, fakeTimers, fixtureCounts, harness, loadLive } from './live-offline.mjs'

const version = process.argv[2] ?? 'candidate'
const LiveDrive = await loadLive(version)
const actualSpawn = harness.spawn
const ready = version === 'baseline' ? true : { mode: 'drive' }

async function modePreflight() {
  const live = new LiveDrive()
  try {
    await live.start()
    await live.setMode('dry-run')
    const start = harness.requests.length
    await assert.rejects(live.act(['click 5 5', 'not a command'], 'drive'), /line 2/)
    const after = await live.act(['click 5 5'])
    assert.equal(after.mode, 'dry-run', 'invalid drive batch changed the mode')
    assert.equal((await fixtureCounts(live)).posts, 0)
    assert.deepEqual(harness.requests.slice(start, start + 2).map(({ op, mode }) => [op, mode]), [
      ['act', 'drive'], ['act', undefined],
    ])
    for (const [lines, args, pattern] of [
      [['hold ctrl'], [], /release/],
      [['click 5 5'], [0, undefined, '111'], /targetPid/],
      [['wait 10000', 'wait 10000', 'wait 2000'], [], /timeout/],
    ]) {
      await assert.rejects(live.act(lines, 'drive', ...args), pattern)
      assert.equal(live.status().mode, 'dry-run')
      assert.equal((await live.observe()).mode, 'dry-run')
    }
    const input = await live.act(['click 5 5'], 'drive', 0, undefined, undefined, true)
    assert.equal(input.mode, 'drive')
    assert.equal(live.status().mode, 'drive')
    assert.ok(input.jpeg && input.coordinateContext)
    assert.ok(!('jpeg' in JSON.parse(live.status().lastResult)))
    const once = (lines = ['click 5 5']) => live.act(lines, 'drive', 0, undefined, undefined, true,
      input.coordinateContext, { operationId: 'fixture-id' })
    const first = await once()
    const posts = (await fixtureCounts(live)).posts
    const replay = await once()
    assert.ok(replay.replayed && !replay.jpeg && replay.frameSeq === first.frameSeq)
    await assert.rejects(once(['click 8 8']), /operationId/)
    assert.equal((await fixtureCounts(live)).posts, posts)
    await live.setMode('dry-run')
    await assert.rejects(once(), /operationId/)
    assert.equal(live.status().mode, 'dry-run')
    await live.stop()
    await live.start()
    await assert.rejects(once(), /operationId/)
    assert.equal((await fixtureCounts(live)).posts, 0)
  } finally {
    await live.stop()
  }
}

async function confirmation() {
  const live = new LiveDrive()
  try {
    await live.start()
    const result = await live.act(['press enter'])
    assert.equal(result.reason, 'confirmation_required')
    assert.equal(result.completed, 0)
    const counts = await fixtureCounts(live)
    assert.equal(counts.confirms, 1)
    assert.equal(counts.posts, 0)
    assert.equal((await live.act(['click 5 5'])).ok, true)
  } finally {
    await live.stop()
  }
}

async function concurrentLifecycle() {
  const live = new LiveDrive()
  try {
    const before = harness.children.length
    await Promise.all([live.start(), live.start()])
    assert.equal(harness.children.length, before + 1)
    const pending = live.act(['wait 3000', 'click 5 5']).catch(error => error.message)
    await assert.rejects(live.setMode('dry-run'), /执行/)
    const results = await Promise.all([live.stop(), live.stop()])
    assert.equal(results[0], results[1])
    assert.match(results[0], /输入释放已确认/)
    const act = await pending
    if (typeof act === 'string') assert.match(act, /结果未知/)
    else assert.equal(act.ok, false)
    assert.equal(harness.children.at(-1).exitCode, 0)
    await live.start()
    assert.equal(harness.children.length, before + 2)
    assert.equal((await live.act(['click 5 5'], 'dry-run')).ok, true)
  } finally {
    await live.stop()
  }
}

async function withFake(run, onRequest = () => {}, startup = true) {
  const timers = fakeTimers()
  let child
  harness.spawn = () => {
    child = new FakeChild(onRequest)
    if (startup) queueMicrotask(() => child.reply(0, ready))
    return child
  }
  try {
    await run(new LiveDrive(), () => child, timers)
  } finally {
    timers.restore()
    harness.spawn = actualSpawn
  }
}

async function sideEffectTimeout() {
  await withFake(async (live, current, timers) => {
    await live.start()
    const child = current()
    const act = live.act(['click 5 5'])
    const rejected = assert.rejects(act, /结果未知/)
    timers.fire(30_000)
    await rejected
    const last = harness.requests.at(-1)
    child.reply(last.id, { ok: true, mode: 'drive' })
    assert.equal(live.status().running, false)
    assert.equal(JSON.parse(live.status().lastResult).outcomeUnknown, true)
    await assert.rejects(live.act(['click 6 6']), /未运行/)
    assert.equal(harness.requests.at(-1), last)
    assert.equal(child.stdin.destroyed, true)
    child.reply(-1, true)
    child.exit(0)
    assert.match(await live.stop(), /输入释放已确认/)
  })
}

async function pipeDrop() {
  await withFake(async (live, current) => {
    await live.start()
    const mode = live.setMode('dry-run')
    const rejection = assert.rejects(mode, /结果未知/)
    const child = current()
    child.stdout.end()
    await rejection
    assert.equal(live.status().running, false)
    assert.equal(child.stdin.destroyed, true)
    child.exit(1)
    assert.match(await live.stop(), /进程已退出.*输入释放未确认/)
  })
}

async function missingModeReply() {
  for (const operation of ['set_mode', 'act']) {
    await withFake(async (live, current, timers) => {
      await live.start()
      if (operation === 'act') await live.setMode('dry-run')
      const child = current()
      const change = operation === 'set_mode' ? live.setMode('dry-run') : live.act(['click 5 5'], 'drive')
      const rejection = assert.rejects(change, /结果未知/)
      const last = harness.requests.at(-1)
      assert.equal(last.op, operation)
      timers.fire(operation === 'set_mode' ? 10_000 : 30_000)
      await rejection
      await assert.rejects(live.act(['click 6 6']), /未运行/)
      assert.equal(live.status().mode, undefined)
      assert.equal(harness.requests.at(-1), last)
      child.reply(last.id, { mode: 'drive', ok: true })
      child.reply(-1, true)
      child.exit(0)
      assert.match(await live.stop(), /输入释放已确认/)
    }, (child, req) => {
      if (operation === 'act' && req.op === 'set_mode') child.reply(req.id, { mode: 'dry-run' })
    })
  }
}

async function releaseFailure() {
  await withFake(async (live) => {
    await live.start()
    const stopped = await live.stop()
    assert.match(stopped, /进程已退出.*输入释放未确认/)
    assert.equal(await live.stop(), stopped)
  }, (child, req) => {
    if (req.op === 'shutdown') {
      child.reply(req.id, true)
      setImmediate(() => {
        child.reply(-1, false)
        child.exit(0)
      })
    }
  })
}

async function forcedExitMissing() {
  await withFake(async (live, current, timers) => {
    await live.start()
    const child = current()
    const act = live.act(['click 5 5'])
    const rejected = act.catch(e => e.message)
    const first = live.stop()
    const second = live.stop()
    await flush()
    timers.fire(3000)
    await flush()
    assert.deepEqual(child.killedWith, ['SIGKILL'])
    if (version !== 'baseline') {
      await assert.rejects(live.start(), /正在停止/)
      timers.fire(1000)
    }
    assert.match(await first, /退出.*未确认/)
    assert.equal(await second, await first)
    assert.match(await rejected, /结果未知/)
    const count = harness.children.length
    await assert.rejects(live.start(), /尚未确认退出/)
    assert.equal(harness.children.length, count)
    child.reply(-1, true)
    child.exit(null, 'SIGKILL')
    assert.match(await live.stop(), /进程已退出.*输入释放未确认/)
    await live.start()
    assert.equal(harness.children.length, count + 1)
    assert.equal(live.running, true)
    current().reply(-1, true)
    current().exit(0)
    assert.match(await live.stop(), /输入释放已确认/)
  }, (child, req) => {
    if (req.op === 'shutdown') child.reply(req.id, true)
  })
}

async function startupCancelAndSanitize() {
  await withFake(async (live, current) => {
    const first = live.start()
    const second = live.start()
    const errors = Promise.allSettled([first, second])
    const child = current()
    const end = live.stop()
    await flush()
    child.reply(0, ready)
    child.reply(-1, true)
    child.exit(0)
    assert.match(await end, /输入释放已确认/)
    assert.ok((await errors).every(result => result.status === 'rejected'))
    const starting = live.start()
    const failure = assert.rejects(starting, { message: 'live drive 启动未完成（退出 7）' })
    current().stderr.write('private stderr fixture')
    current().stdout.write(JSON.stringify({ id: 0, error: 'private stdout fixture' }) + '\n')
    current().exit(7)
    await failure
    const restarted = live.start()
    current().reply(0, ready)
    await restarted
    current().reply(-1, true)
    current().exit(0)
    await live.stop()
  }, undefined, false)
}

let failed = false
for (const test of [modePreflight, confirmation, concurrentLifecycle, sideEffectTimeout, pipeDrop, missingModeReply,
  releaseFailure, forcedExitMissing,
  startupCancelAndSanitize]) {
  try {
    await test()
    console.log(`PASS ${test.name}`)
  } catch (error) {
    failed = true
    console.log(`FAIL ${test.name}: ${error.message}`)
  }
}
process.exitCode = failed ? 1 : 0
