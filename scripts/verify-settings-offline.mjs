import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = path.join(root, 'dist')
const deps = process.env.FREEFALL_SETTINGS_TEST_DEPS || path.join(root, 'node_modules')
const require = createRequire(import.meta.url)
const { build } = require(path.join(deps, 'esbuild'))
await mkdir(dist, { recursive: true })
const sandbox = await mkdtemp(path.join(dist, 'settings-'))
after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 3 }))

// Execute the actual settings handler. The probe stand-in cannot launch an
// adapter; the worker's only host capability is IPC to an in-memory Map.
const worker = path.join(sandbox, 'settings-worker.mjs')
await build({
  stdin: {
    resolveDir: root,
    contents: `
      import { pages } from './src/entries/pages.ts'
      import { readProfile } from './src/config/profile.ts'
      import { resolveEffective } from './src/config/store.ts'
      import { homedir } from 'node:os'
      if (homedir() !== process.env.HOME || homedir() !== process.env.USERPROFILE)
        throw Error('isolated home check failed')
      const { getSettings, saveSettings, testConnection } = pages['freefall-setup']
      let id = 0
      function request(method, args) {
        const key = ++id
        return new Promise((resolve, reject) => {
          const onReply = (message) => {
            if (message.reply !== key) return
            process.off('message', onReply)
            if (message.error) reject(Error(message.error))
            else resolve(message.value)
          }
          process.on('message', onReply)
          process.send({ key, method, args })
        })
      }
      process.on('message', async ({ call, params, settings }) => {
        if (!call) return
        const ctx = { settings, host: { storage: {
          get: (key) => request('get', [key]),
          set: (key, value) => request('set', [key, value]),
        } } }
        try {
          const methods = { getSettings, saveSettings, testConnection, readProfile,
            resolveEffective: (_params, ctx) => resolveEffective(ctx) }
          process.send({ ok: true, value: await methods[call](params, ctx) })
        } catch (error) {
          process.send({ ok: false, error: error.message })
        }
      })
    `,
  },
  outfile: worker,
  bundle: true,
  platform: 'node',
  format: 'esm',
  nodePaths: [deps],
  plugins: [{
    name: 'offline-settings',
    setup(builder) {
      builder.onResolve({ filter: /^(\.\.\/backend\/desktop|\.\/runtime)\.js$/ }, ({ path }) =>
        ({ path, namespace: 'fake' }))
      builder.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
        contents: 'export const probeDesktop = async (value) => JSON.stringify(value); export const forgetAdapters = () => {}',
      }))
    },
  }],
})

const { outputFiles: [browser] } = await build({
  absWorkingDir: root,
  entryPoints: ['src/page/page.ts'],
  bundle: true,
  format: 'iife',
  write: false,
  nodePaths: [deps],
})
const html = await readFile(path.join(root, 'src/page/index.html'), 'utf8')
const storageKey = 'config'
const sensitive = 'synthetic-private-diagnostic'
const legacy = {
  freefallExe: 'legacy-exe', freefallConfig: 'legacy-config', freefallEndpoint: 'https://legacy.invalid',
}
const empty = { freefallExe: '', freefallConfig: '', freefallEndpoint: '' }
const next = { freefallExe: 'new-exe', freefallConfig: '', freefallEndpoint: 'https://new.invalid' }

async function fixture(t, initial) {
  const home = await mkdtemp(path.join(sandbox, 'h-'))
  const dir = path.join(home, '.config', 'freefall')
  const file = path.join(dir, 'antumi-settings.json')
  const store = new Map(initial === undefined ? [] : [[storageKey, initial]])
  const profile = async () => JSON.parse(await readFile(file, 'utf8'))
  const host = { get: (key) => store.get(key), set: (key, value) => store.set(key, value) }
  function call(method, params, settings = legacy, overrides = host) {
    const child = fork(worker, [], {
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const exited = once(child, 'exit')
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('worker timeout: ' + method)), 8000)
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
      child.once('exit', (code) => { clearTimeout(timer); reject(Error('worker exited: ' + code)) })
      child.on('message', async (message) => {
        if ('ok' in message) {
          clearTimeout(timer)
          child.disconnect()
          resolve(message)
          return
        }
        try {
          assert.equal(message.args[0], storageKey)
          const value = await overrides[message.method](...message.args)
          if (child.connected) child.send({ reply: message.key, value: message.method === 'get' ? value : undefined })
        } catch {
          if (child.connected) child.send({ reply: message.key, error: sensitive })
        }
      })
      child.send({ call: method, params, settings })
    })
  }
  return { call, dir, file, host, profile, store }
}

test('legacy fallback by field, explicit clearing and read-only calls', async (t) => {
  const f = await fixture(t)
  assert.deepEqual((await f.call('getSettings')).value.value, legacy)
  f.store.set(storageKey, { freefallExe: '', freefallConfig: '  ' })
  const expected = { ...empty, freefallEndpoint: legacy.freefallEndpoint }
  assert.deepEqual((await f.call('getSettings')).value.value, expected)
  assert.deepEqual((await f.call('resolveEffective')).value, expected)
  assert.deepEqual(JSON.parse((await f.call('testConnection')).value.notice), expected)
  assert.deepEqual((await f.call('readProfile')).value, {})
  await assert.rejects(readdir(f.dir), { code: 'ENOENT' })
  assert.deepEqual(f.store.get(storageKey), { freefallExe: '', freefallConfig: '  ' })
})

test('validated settings round-trip through both stores, including a cleared legacy value', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.call('saveSettings', { ...next, freefallExe: ' new-exe ' })).ok, true)
  assert.deepEqual((await f.call('getSettings')).value.value, next)
  assert.deepEqual((await f.call('readProfile')).value, next)
  assert.deepEqual(await f.profile(), next)
  assert.deepEqual(await readdir(f.dir), [path.basename(f.file)])
  for (const endpoint of ['http://bad.invalid', 'https://user@bad.invalid', 'https://bad.invalid/?a=1', 'https://bad.invalid/#x']) {
    const result = await f.call('saveSettings', { freefallEndpoint: endpoint })
    assert.equal(result.ok, false)
    assert.match(result.error, /https/)
  }
  assert.deepEqual(f.store.get(storageKey), next)
  assert.deepEqual(await f.profile(), next)
})

test('disk failure after host write keeps old profile and retry converges', async (t) => {
  const f = await fixture(t, legacy)
  await mkdir(f.dir, { recursive: true })
  const original = JSON.stringify(legacy)
  await writeFile(f.file, original)
  const parked = f.file + '.parked'
  const blockingHost = { ...f.host, async set(key, value) {
    await rename(f.file, parked)
    await mkdir(f.file)
    f.host.set(key, value)
  } }
  const failed = await f.call('saveSettings', next, legacy, blockingHost)
  assert.equal(failed.ok, false)
  assert.match(failed.error, /Antumi 设置已保存.*MCP/)
  assert.doesNotMatch(failed.error, /EPERM|EISDIR|settings-worker/)
  assert.deepEqual(f.store.get(storageKey), next)
  assert.equal(await readFile(parked, 'utf8'), original)
  assert.deepEqual((await readdir(f.dir)).sort(), [path.basename(f.file), path.basename(parked)].sort())
  await rm(f.file, { recursive: true })
  await rename(parked, f.file)
  assert.equal((await f.call('saveSettings', next)).ok, true)
  assert.deepEqual(await f.profile(), next)
  assert.deepEqual(await readdir(f.dir), [path.basename(f.file)])
})

test('disk preparation failure leaves host untouched, then save can retry', async (t) => {
  const f = await fixture(t, legacy)
  const blocked = path.dirname(f.dir)
  await writeFile(blocked, 'synthetic obstruction')
  const failed = await f.call('saveSettings', next)
  assert.equal(failed.ok, false)
  assert.match(failed.error, /Antumi 设置未写入/)
  assert.deepEqual(f.store.get(storageKey), legacy)
  await rm(blocked)
  assert.equal((await f.call('saveSettings', next)).ok, true)
  assert.deepEqual(await f.profile(), next)
})

test('host read and write failures, retry and legacy profile', async (t) => {
  const f = await fixture(t, legacy)
  await mkdir(f.dir, { recursive: true })
  await writeFile(f.file, '{"freefallExe":" old-profile "}')
  assert.deepEqual((await f.call('readProfile')).value, { ...empty, freefallExe: 'old-profile' })
  const fail = () => { throw Error(sensitive) }
  const readError = { ...f.host, get: fail }
  const load = await f.call('getSettings', null, legacy, readError)
  assert.equal(load.ok, false)
  assert.doesNotMatch(load.error, new RegExp(sensitive))
  assert.deepEqual((await f.call('resolveEffective', null, legacy, readError)).value, legacy)
  const rejected = await f.call('saveSettings', next, legacy, { ...f.host, set: fail })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error, /无法确认 Antumi/)
  assert.doesNotMatch(rejected.error, new RegExp(sensitive))
  assert.deepEqual(await f.profile(), { freefallExe: ' old-profile ' })
  assert.deepEqual(f.store.get(storageKey), legacy)
  const uncertain = await f.call('saveSettings', next, legacy, { ...f.host, set(key, value) {
    f.host.set(key, value)
    fail()
  } })
  assert.equal(uncertain.ok, false)
  assert.deepEqual(f.store.get(storageKey), next)
  assert.deepEqual(await f.profile(), { freefallExe: ' old-profile ' })
  assert.equal((await f.call('saveSettings', next, legacy, readError)).ok, true)
  assert.deepEqual(await f.profile(), next)
  await writeFile(f.file, 'invalid profile ' + sensitive)
  const invalid = await f.call('readProfile')
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /无法读取 Freefall 本地配置/)
  assert.doesNotMatch(invalid.error, new RegExp(sensitive))
  assert.equal(await readFile(f.file, 'utf8'), 'invalid profile ' + sensitive)
})

test('overlapping saves in separate page processes cannot interleave writes', async (t) => {
  const f = await fixture(t, legacy)
  let entered
  let release
  const started = new Promise((resolve) => { entered = resolve })
  const delayed = new Promise((resolve) => { release = resolve })
  const first = f.call('saveSettings', next, legacy, { ...f.host, async set(key, value) {
    f.host.set(key, value)
    entered()
    await delayed
  } })
  // Bound a failure before the first host write as well as the worker RPCs.
  try {
    await Promise.race([started, first.then(() => assert.fail('first save finished early'))])
    const competitor = await f.call('saveSettings', empty)
    assert.equal(competitor.ok, false)
    assert.match(competitor.error, /另一个 Freefall 设置保存/)
    assert.deepEqual(f.store.get(storageKey), next)
  } finally {
    release()
    await first
  }
  assert.deepEqual(await f.profile(), next)
  assert.equal((await f.call('saveSettings', empty)).ok, true)
  assert.deepEqual(f.store.get(storageKey), empty)
  assert.deepEqual(await f.profile(), empty)
})

test('a later save clears temporary files of an exited process without touching legacy names', async (t) => {
  const f = await fixture(t, legacy)
  await mkdir(f.dir, { recursive: true })
  const child = spawn(process.execPath, ['-e', ''], {
    env: { HOME: path.dirname(path.dirname(f.dir)), USERPROFILE: path.dirname(path.dirname(f.dir)) },
    stdio: 'ignore',
  })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
  const older = f.file + '.' + randomUUID()
  await writeFile(older, 'older temporary file')
  await writeFile(f.file + '.save-' + child.pid + '-' + randomUUID(), '')
  await writeFile(f.file + '.tmp-' + child.pid + '-' + randomUUID(), 'interrupted write')
  assert.equal((await f.call('saveSettings', next)).ok, true)
  assert.deepEqual((await readdir(f.dir)).sort(), [f.file, older].map((p) => path.basename(p)).sort())
  assert.equal(await readFile(older, 'utf8'), 'older temporary file')
  assert.deepEqual(await f.profile(), next)
})

function page() {
  const elements = new Map()
  for (const id of [...Object.keys(empty), 'save', 'test', 'retry', 'msg']) {
    const tag = html.match(new RegExp('<[^>]+id="' + id + '"[^>]*>'))?.[0] ?? ''
    const listeners = new Map()
    elements.set(id, {
      disabled: /\bdisabled\b/.test(tag), hidden: /\bhidden\b/.test(tag), value: '', textContent: '',
      addEventListener(name, listener) { listeners.set(name, listener) },
      click() { if (!this.disabled && !this.hidden) return listeners.get('click')?.() },
    })
  }
  const outgoing = []
  const pending = new Map()
  const events = new Map()
  const parent = { postMessage(message) { outgoing.push(message) } }
  function receive(message) {
    events.get('message')({ source: parent, data: { antumiPluginPage: 'settings', ...message } })
  }
  runInNewContext(browser.text, {
    parent, location: { hash: '#settings' }, TextEncoder,
    document: {
      getElementById: (id) => elements.get(id),
      documentElement: { style: {}, dataset: {} },
    },
    window: {
      addEventListener: (name, listener) => events.set(name, listener),
      removeEventListener: (name) => events.delete(name),
    },
    setTimeout(callback, delay) { pending.set(delay, callback); return delay },
    clearTimeout: (id) => pending.delete(id),
  })
  return {
    outgoing, elements,
    expireConnect: () => pending.get(10_000)(),
    init: () => receive({ kind: 'init', theme: { scheme: 'light', variables: {} }, locale: 'zh-CN', state: null }),
    answer(response) { receive({ kind: 'response', id: outgoing.at(-1).id, ...response }) },
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const actions = (p) => ['save', 'test'].map((id) => p.elements.get(id).disabled)

test('bridge rejection is shown safely and an in-page retry can connect', async () => {
  const p = page()
  assert.deepEqual(actions(p), [true, true])
  p.expireConnect()
  await tick()
  assert.match(p.elements.get('msg').textContent, /连接.*失败/)
  assert.doesNotMatch(p.elements.get('msg').textContent, /timed out/)
  assert.deepEqual(actions(p), [true, true])
  p.elements.get('retry').click()
  assert.equal(p.outgoing.at(-1).kind, 'ready')
  p.init()
  await tick()
  assert.equal(p.outgoing.at(-1).method, 'getSettings')
  p.answer({ result: { value: next } })
  await tick()
  assert.deepEqual(actions(p), [false, false])
})

test('loading failure blocks writes, then successful load and operations restore buttons', async () => {
  const p = page()
  p.init()
  await tick()
  assert.deepEqual(actions(p), [true, true])
  p.answer({ error: sensitive })
  await tick()
  assert.match(p.elements.get('msg').textContent, /读取.*失败/)
  assert.doesNotMatch(p.elements.get('msg').textContent, new RegExp(sensitive))
  assert.deepEqual(actions(p), [true, true])
  p.elements.get('save').click()
  p.elements.get('test').click()
  assert.equal(p.outgoing.at(-1).method, 'getSettings')
  p.elements.get('retry').click()
  await tick()
  p.answer({ result: null })
  await tick()
  assert.deepEqual(actions(p), [true, true])
  p.elements.get('retry').click()
  await tick()
  p.answer({ result: { value: next } })
  await tick()
  assert.deepEqual(actions(p), [false, false])
  assert.equal(p.elements.get('freefallExe').value, next.freefallExe)
  const saving = p.elements.get('save').click()
  assert.deepEqual(actions(p), [true, true])
  assert.deepEqual(JSON.parse(JSON.stringify(p.outgoing.at(-1).params)), next)
  p.answer({ result: { notice: '已保存' } })
  await saving
  assert.match(p.elements.get('msg').textContent, /已保存/)
  assert.deepEqual(actions(p), [false, false])
  const testing = p.elements.get('test').click()
  assert.deepEqual(actions(p), [true, true])
  p.answer({ result: { notice: '连接正常' } })
  await testing
  assert.equal(p.elements.get('msg').textContent, '连接正常')
  assert.deepEqual(actions(p), [false, false])
  const partial = 'Antumi 设置已保存，MCP 本地配置未更新。请检查本地配置目录并重新保存。'
  const savingAgain = p.elements.get('save').click()
  p.answer({ error: partial })
  await savingAgain
  assert.equal(p.elements.get('msg').textContent, partial)
  assert.deepEqual(actions(p), [false, false])
  const testingAgain = p.elements.get('test').click()
  p.answer({ error: sensitive })
  await testingAgain
  assert.match(p.elements.get('msg').textContent, /连接测试失败/)
  assert.doesNotMatch(p.elements.get('msg').textContent, new RegExp(sensitive))
  assert.deepEqual(actions(p), [false, false])
})
