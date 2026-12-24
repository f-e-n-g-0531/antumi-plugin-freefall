import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { fixtureCounts, harness, loadLive } from './live-offline.mjs'

const n = Number(process.argv[2] ?? 20)
assert.ok(Number.isInteger(n) && n >= 20 && n <= 50, 'sample count must be 20-50')

function percentile(sorted, p) {
  return sorted[Math.ceil(sorted.length * p) - 1]
}

async function measure(LiveDrive, version, modePath, returnFrame, settleMs, repeatMode = false) {
  const live = new LiveDrive()
  const samples = []
  const requestCounts = {}
  let expectedPosts = 0
  const firstChild = harness.children.length
  try {
    await live.start()
    if (modePath === 'dry-run') await live.setMode(modePath)
    let seq = (await live.observe(true)).seq
    const before = await fixtureCounts(live)
    for (let i = 0; i < n; i++) {
      const mode = modePath === 'alternating' ? (i % 2 ? 'drive' : 'dry-run') : modePath
      const first = harness.requests.length
      const started = performance.now()
      if (repeatMode) assert.equal((await live.setMode(mode)).mode, mode)
      const actStarted = performance.now()
      const result = await live.act(['click 5 5'], mode, settleMs, undefined, undefined, returnFrame)
      const actEnded = performance.now()
      const frame = returnFrame ? { seq: result.frameSeq, jpeg: result.jpeg } : await live.observe(true)
      const ended = performance.now()
      const requests = harness.requests.slice(first).map(({ op }) => op)
      for (const op of requests) requestCounts[op] = (requestCounts[op] ?? 0) + 1
      assert.ok(result.ok && frame.jpeg, JSON.stringify({ version, modePath, returnFrame, settleMs, result }))
      assert.equal(result.mode, mode)
      const [width, height, captureMarker, posts, origin] = JSON.parse(Buffer.from(frame.jpeg, 'base64'))
      assert.ok(captureMarker > 0)
      assert.deepEqual([width, height, origin], [120, 90, 0])
      if (mode === 'drive') expectedPosts += 2
      samples.push({ ms: Number((ended - started).toFixed(3)),
        modeMs: repeatMode ? Number((actStarted - started).toFixed(3)) : 0,
        actMs: Number((actEnded - actStarted).toFixed(3)),
        frameMs: returnFrame ? 0 : Number((ended - actEnded).toFixed(3)),
        mode, requests, frameSeq: frame.seq, captureMarker, posts, expectedPosts,
        stale: frame.seq <= seq || posts < expectedPosts })
      seq = frame.seq
    }
    const after = await fixtureCounts(live)
    const delta = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]))
    assert.equal(delta.posts, expectedPosts)
    const expectedChanges = modePath === 'alternating' || (repeatMode && version === 'round2') ? n : 0
    assert.equal(delta.modes, expectedChanges)
    assert.equal(delta.mode_confirm_base64, modePath === 'alternating' || repeatMode ? n : 0)
    const stale = samples.filter(sample => sample.stale).length
    const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b)
    console.log(JSON.stringify({ version, modePath, returnFrame, settleMs, repeatMode, n,
      processes: harness.children.length - firstChild,
      requests: Object.values(requestCounts).reduce((total, count) => total + count, 0), requestCounts,
      ...delta, stale, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), samples }))
    assert.equal(stale, 0)
  } finally {
    await live.stop()
  }
}

const builds = []
for (const version of ['round2', 'candidate']) builds.push([version, await loadLive(version)])
for (const modePath of ['alternating', 'drive', 'dry-run']) {
  for (const settleMs of [0, 30]) {
    for (const returnFrame of [false, true]) {
      for (const [version, LiveDrive] of builds) {
        await measure(LiveDrive, version, modePath, returnFrame, settleMs)
      }
      if (modePath !== 'alternating') {
        for (const [version, LiveDrive] of builds) {
          await measure(LiveDrive, version, modePath, returnFrame, settleMs, true)
        }
      }
    }
  }
}
