import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const script = fileURLToPath(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const artifact = path.join(root, 'dist', 'plugin')
const fakePath = (dir) => path.join(dir, 'freefall')
const entryNames = { host: 'main.mjs', mcp: 'mcp.mjs' }
const makeWindow = (pid) => ({ hwnd: 'A', pid, processName: 'Editor', minimized: false,
  foreground: true, title: 'Fixture Window', rect: '(0,0)-(16,16)' })

export function fixture(name, windows = [[makeWindow(123)]], version = '0.3.0') {
  assert.ok(process.env.FREEFALL_OFFLINE_PYTHON && path.isAbsolute(process.env.FREEFALL_OFFLINE_PYTHON),
    'Set FREEFALL_OFFLINE_PYTHON to an absolute Python executable')
  const tests = path.join(root, 'dist', 'cf')
  mkdirSync(tests, { recursive: true })
  const dir = mkdtempSync(path.join(tests, name + '-'))
  const install = fakePath(dir)
  for (const file of ['bin/freefall-windows.exe', 'brain/python/python.exe',
    'brain/python/Lib/site-packages/freefall/__init__.py']) {
    const output = path.join(install, file)
    mkdirSync(path.dirname(output), { recursive: true })
    if (file.endsWith('.py')) {
      if (version !== null) writeFileSync(output, `__version__ = ${JSON.stringify(version)}\n`)
    } else writeFileSync(output, 'non-executable fixture\n')
  }
  const dataDir = path.join(dir, 'data')
  const profile = path.join(dir, '.config', 'freefall')
  mkdirSync(profile, { recursive: true })
  writeFileSync(path.join(profile, 'antumi-settings.json'), JSON.stringify({ freefallExe: install }))
  writeFileSync(path.join(dir, 'windows.json'), JSON.stringify(windows))
  writeFileSync(path.join(dir, 'events'), '')
  const env = { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    TEMP: dir, TMP: dir, FREEFALL_FIXTURE_DIR: dir, FREEFALL_FIXTURE_VERSION: version ?? 'unknown',
    FREEFALL_OFFLINE_PYTHON: process.env.FREEFALL_OFFLINE_PYTHON }
  const args = (kind) => ['--disallow-code-generation-from-strings', script, kind]
  return {
    args, env, install, dataDir,
    events: () => readFileSync(path.join(dir, 'events'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
  }
}

export async function hostCall(state, id, params = {}) {
  const child = spawn(process.execPath, state.args('host'), { env: state.env, windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const send = (value) => child.stdin.write(JSON.stringify(value) + '\n')
  send({ type: 'call', id: 'hs', method: 'handshake', params: { protocolVersion: 1, features: ['host-api'] } })
  let answer
  const timer = setTimeout(() => child.kill(), 15_000)
  try {
    for await (const line of lines) {
      const msg = JSON.parse(line)
      if (msg.type === 'result' && msg.id === 'hs') {
        send({ type: 'call', id: 'cmd', method: 'command', params: { id, args: { params },
          context: { locale: 'zh-CN', settings: { freefallExe: state.install }, secrets: {}, dataDir: state.dataDir } } })
      } else if (msg.type === 'host') {
        assert.equal(msg.method, 'storage.get')
        send({ type: 'hostResult', id: msg.id, result: { value: null } })
      } else if (msg.id === 'cmd') {
        answer = msg
        child.stdin.end()
      }
    }
    assert.equal(await exited, 0, stderr)
    assert.ok(answer, stderr)
    return { ...answer, pid: child.pid }
  } finally {
    clearTimeout(timer)
    child.kill()
  }
}

function trace(dir, event) {
  appendFileSync(path.join(dir, 'events'), JSON.stringify({ ...event, pid: process.pid }) + '\n')
}

async function runEntry(kind, dir) {
  const entry = pathToFileURL(path.join(artifact, entryNames[kind])).href
  const fakeChild = 'data:text/javascript,' + encodeURIComponent(
    'export const { spawn, execFile } = globalThis[Symbol.for("freefall-control-fixture")]')
  const fakeOs = await import('node:os')
  fakeOs.default.homedir = () => dir
  syncBuiltinESMExports()
  const windows = JSON.parse(readFileSync(path.join(dir, 'windows.json'), 'utf8'))
  let scan = 0
  globalThis[Symbol.for('freefall-control-fixture')] = {
    execFile: Object.assign(() => assert.fail('expected promisified execFile'), {
      [Symbol.for('nodejs.util.promisify.custom')]: async (file, args) => {
        if (file === path.join(fakePath(dir), 'bin', 'freefall-windows.exe')) {
          assert.deepEqual(args, ['--help'])
          trace(dir, { event: 'help' })
          return { stdout: '--private --text --mode background', stderr: '' }
        }
        if (file === path.join(fakePath(dir), 'brain', 'python', 'python.exe')) {
          assert.deepEqual(args, ['-I', '-B', '-S', path.join(artifact, 'live_windows.py')])
          trace(dir, { event: 'windows' })
          const result = windows[Math.min(scan++, windows.length - 1)]
          if (result === null) throw Error('fixture enumeration failed')
          return { stdout: JSON.stringify(result) }
        }
        assert.equal(file, 'powershell.exe')
        assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand'])
        const screenshot = Buffer.from(args[3], 'base64').toString('utf16le')
        if (screenshot.includes('FocusedElement')) {
          assert.ok(screenshot.includes('IsPasswordProperty') && !screenshot.includes('.Current.Name'))
          return { stdout: 'ControlType.Edit:True' }
        }
        assert.ok(screenshot.includes(dir) && screenshot.includes('CopyFromScreen'))
        assert.match(screenshot, /Assert-CapturePrivacy; .*CopyFromScreen.*Assert-CapturePrivacy; .*\.Save\(/)
        assert.match(screenshot, /\$ErrorActionPreference = 'Stop'.*CopyFromScreen.*\.Save\(/)
        trace(dir, { event: 'capture' })
        return { stdout: '16x16' }
      },
    }),
    spawn(file, args, options) {
      const python = path.join(fakePath(dir), 'brain', 'python', 'python.exe')
      assert.equal(file, python)
      assert.deepEqual(args.slice(0, 2), ['-I', '-B'])
      if (args[2] === path.join(artifact, 'adapter.py')) {
        assert.equal(args[3], 'mcp')
        trace(dir, { event: 'adapter-spawn' })
        return spawn(process.execPath, [script, 'adapter'], { ...options, env: process.env })
      }
      assert.equal(args[2], path.join(artifact, 'driver.py'))
      trace(dir, { event: 'live-spawn' })
      return spawn(process.env.FREEFALL_OFFLINE_PYTHON,
        ['-I', '-B', '-S', path.join(root, 'scripts', 'live-fixture.py'), args[2], dir],
        { ...options, env: process.env })
    },
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === entry && ['node:child_process', 'child_process'].includes(specifier))
        return { url: fakeChild, shortCircuit: true }
      return next(specifier, context)
    },
  })
  trace(dir, { event: kind })
  try {
    await import(entry)
  } finally {
    hooks.deregister()
  }
}

async function runAdapter(dir) {
  const server = new McpServer({ name: 'offline-adapter', version: process.env.FREEFALL_FIXTURE_VERSION })
  server.registerTool('freefall_preflight', {}, async () => ({ content: [{ type: 'text', text: '{"config":"valid"}' }] }))
  server.registerTool('freefall_windows_task', { inputSchema: {
    app: z.string(), pid: z.int().positive(), text: z.string(), seconds: z.int(), mode: z.enum(['dry-run', 'background']),
  } }, async (args, { signal }) => {
    trace(dir, { event: 'task', args })
    if (args.text === 'hold fixture') {
      await new Promise(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', resolve, { once: true })
      })
      trace(dir, { event: 'task-cancel' })
    }
    if (args.text.startsWith('fail:')) {
      const control = { reason: args.text.slice(5), acknowledgedCommands: 1, outcomeUnknown: false }
      return { content: [{ type: 'text', text: JSON.stringify({ control, output: 'private fixture' }) }] }
    }
    return { content: [{ type: 'text', text: 'fixture result' }] }
  })
  const transport = new StdioServerTransport()
  server.server.onclose = () => trace(dir, { event: 'adapter-close' })
  process.stdin.once('end', () => {
    void server.close()
  })
  await server.connect(transport)
}

if (process.argv[1] === script) {
  const dir = process.env.FREEFALL_FIXTURE_DIR
  const kind = process.argv[2]
  assert.ok(dir && path.dirname(dir) === path.join(root, 'dist', 'cf'))
  if (kind === 'adapter') await runAdapter(dir)
  else if (Object.hasOwn(entryNames, kind)) await runEntry(kind, dir)
  else assert.fail('unknown fixture entry')
}
