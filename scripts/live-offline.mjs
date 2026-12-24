import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const baseline = '9abaa2c9e30fb79e3ad14a0eaa618b69116a3f38'
export const python = process.env.FREEFALL_OFFLINE_PYTHON || 'python'
const fixture = path.join(root, 'scripts/live-fixture.py')
const bridge = (source) => `data:text/javascript,${encodeURIComponent(source)}`
export const harness = { requests: [], children: [], spawn: spawnFixture }
const hookKey = Symbol.for('freefall-offline-fixture')
globalThis[hookKey] = harness

function spawnFixture(_python, args) {
  const [, , driver] = args
  // A fixed entry point preinstalls every SDK and OS stub before reading the driver.
  return spawn(python, ['-I', '-B', '-S', fixture, driver], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
}

export function sourceDir(version) {
  if (version === 'candidate') return path.join(root, 'src')
  if (version !== 'baseline' && version !== 'round2') throw Error('Expected baseline, round2 or candidate')
  const dir = path.join(root, 'dist', 'live-' + version)
  const round2 = process.env.FREEFALL_ROUND2_SNAPSHOT || path.join(root, 'dist/r2')
  mkdirSync(path.join(dir, 'backend'), { recursive: true })
  for (const name of ['live.ts', 'backend/driverPipe.ts', 'driver.py', 'live_media.py', 'live_target.py', 'live_windows.py']) {
    const inherited = ['live.ts', 'backend/driverPipe.ts', 'driver.py'].includes(name)
    const value = version === 'round2' && inherited
      ? readFileSync(path.join(round2, 'src', name))
      : execFileSync('git', ['show', `${baseline}:src/${name}`], { cwd: root, windowsHide: true })
    writeFileSync(path.join(dir, name), value)
  }
  return dir
}

export async function loadLive(version) {
  const { registerHooks, stripTypeScriptTypes } = nodeModule
  if (!registerHooks || !stripTypeScriptTypes)
    throw Error('Offline live tools require Node 22.15+ on 22.x, 23.5+ on 23.x, or Node 24+')
  const dir = sourceDir(version)
  const live = pathToFileURL(path.join(dir, 'live.ts')).href
  const pipe = pathToFileURL(path.join(dir, 'backend/driverPipe.ts')).href
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === live) {
        if (specifier === './backend/driverPipe.js') return { url: pipe, shortCircuit: true }
        if (specifier === './install.js') return {
          url: bridge('export const installation = () => ({ python: "fixture", site: "fixture" })'), shortCircuit: true,
        }
        if (specifier === 'node:child_process') return {
          url: bridge(`export const spawn = (...args) => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hookKey))})].launch(...args)`),
          shortCircuit: true,
        }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url !== live && url !== pipe) return next(url, context)
      // Desugar only the production constructor parameter properties, so this
      // runs with Node's built-in TS stripping and zero installed JS packages.
      const source = readFileSync(fileURLToPath(url), 'utf8')
        .replace('constructor(private exe?: string) {}', 'private exe?: string\n  constructor(exe?: string) { this.exe = exe }')
        .replace(/constructor\(readonly proc: ChildProcessWithoutNullStreams(, private onFailure: \(\) => void)?\) \{/,
          (_line, callback) => callback
            ? 'readonly proc: ChildProcessWithoutNullStreams\n  private onFailure: () => void\n  constructor(proc: ChildProcessWithoutNullStreams, onFailure: () => void) { this.proc = proc; this.onFailure = onFailure;'
            : 'readonly proc: ChildProcessWithoutNullStreams\n  constructor(proc: ChildProcessWithoutNullStreams) { this.proc = proc;')
      return { format: 'module', source: stripTypeScriptTypes(source), shortCircuit: true }
    },
  })
  try {
    harness.launch = (...args) => {
      const child = harness.spawn(...args)
      harness.children.push(child)
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (line, ...rest) => {
        harness.requests.push(JSON.parse(line))
        return write(line, ...rest)
      }
      return child
    }
    return (await import(live)).LiveDrive
  } finally {
    hooks.deregister()
  }
}

export class FakeChild extends EventEmitter {
  pid = 100
  exitCode = null
  signalCode = null
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killedWith = []

  constructor(onRequest) {
    super()
    this.stdin.on('data', (chunk) => onRequest(this, JSON.parse(chunk.toString())))
  }

  reply(id, value) {
    this.stdout.write(JSON.stringify({ id, value }) + '\n')
  }

  kill(signal) {
    this.killedWith.push(signal)
    return true
  }

  exit(code, signal = null) {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, signal)
  }
}

export function fakeTimers() {
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const timers = new Map()
  globalThis.setTimeout = (fn, ms) => {
    const token = Symbol()
    timers.set(token, { fn, ms })
    return token
  }
  globalThis.clearTimeout = (token) => timers.delete(token)
  return {
    fire(ms) {
      const item = [...timers].find(([, timer]) => timer.ms === ms)
      if (!item) throw Error(`No pending timer for ${ms} ms`)
      timers.delete(item[0])
      item[1].fn()
    },
    restore() {
      globalThis.setTimeout = originalSet
      globalThis.clearTimeout = originalClear
    },
  }
}

export function fixtureCounts(live) {
  return live.request({ op: 'fixture_counts' }, 5000)
}
