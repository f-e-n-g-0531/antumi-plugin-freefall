import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const source = new URL('../src/backend/screenshot.ts', import.meta.url)
const fake = 'data:text/javascript,export const captureScreen = path => globalThis.fakeCapture(path)'
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === source.href && specifier === '../windows.js') {
      return { url: fake, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const { captureToDataDir } = await import(source.href)
hooks.deregister()
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
await mkdir(dist, { recursive: true })
const root = await mkdtemp(path.join(dist, 'verify-capture-'))
const clock = Date.now
try {
  Date.now = () => 123
  const dir = path.join(root, 'data')
  await mkdir(dir)
  const existing = path.join(dir, 'capture-123.png')
  await writeFile(existing, 'keep', { flag: 'wx' })
  const outputs = []
  globalThis.fakeCapture = async file => {
    const size = (outputs.length + 1) + 'x1'
    outputs.push({ file, size })
    await writeFile(file, size)
    return size
  }
  const notices = await Promise.all(Array.from({ length: 8 }, () => captureToDataDir(dir)))
  const paths = new Set(outputs.map(item => item.file))
  const original = await readFile(existing, 'utf8')
  console.log('fixed clock: unique=' + paths.size + '/8 existing=' + original)
  assert.equal(paths.size, 8)
  assert.equal(original, 'keep')
  for (const { file, size } of outputs) {
    assert.equal(path.dirname(file), dir)
    assert.equal(path.extname(file), '.png')
    assert.equal(await readFile(file, 'utf8'), size)
    assert.ok(notices.includes('截图完成 ' + file + '（' + size + '）。整屏可能包含多个显示器，操作坐标以 liveFrame 为准。'))
  }
  const before = await readdir(dir)
  const failure = new Error('partial capture')
  globalThis.fakeCapture = async file => {
    await writeFile(file, 'partial')
    throw failure
  }
  await assert.rejects(captureToDataDir(dir), error => error === failure)
  assert.deepEqual(await readdir(dir), before)
  assert.equal(await readFile(existing, 'utf8'), 'keep')
  const clean = path.join(root, 'clean')
  globalThis.fakeCapture = async file => {
    await writeFile(file, 'image')
    return '1x1'
  }
  const notice = await captureToDataDir(clean)
  assert.ok(notice.includes(path.join(clean, 'capture-123.png') + '（1x1）'))
  assert.deepEqual(await readdir(clean), ['capture-123.png'])
  console.log('PASS notices, contents, partial failure cleanup and error identity')
} finally {
  Date.now = clock
  delete globalThis.fakeCapture
  await rm(root, { recursive: true, force: true })
}
