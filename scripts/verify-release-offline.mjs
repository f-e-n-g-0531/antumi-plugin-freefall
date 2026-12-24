import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')
const source = workflow.match(/<<'NODE'\n([\s\S]*?)\n +NODE\n/)[1]
// Only evaluate the publishing function. The sandbox has no process, CLI or network transport.
const code = source.match(/async function publish\([\s\S]*?\n +\/\/ Production transport/)[0]
const publish = runInNewContext(code + '\npublish', { Buffer, createHash }, {
  contextCodeGeneration: { strings: false, wasm: false },
})
const sha = 'a'.repeat(40)
const tag = 'v0.5.2'
const name = 'antumi-plugin-freefall-0.5.2.zip'
const path = 'dist/' + name
const checksumName = name + '.sha256'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture() {
  const state = { writes: [], assets: [], target: sha, releases: [] }
  let id = 10
  async function api(method, endpoint, data, mode) {
    if (method !== 'GET') state.writes.push(method + ' ' + endpoint)
    if (method === 'GET' && endpoint === '/git/ref/tags/' + tag) {
      return { object: { type: 'tag', sha: 'b'.repeat(40) } }
    }
    if (method === 'GET' && endpoint === '/git/tags/' + 'b'.repeat(40)) {
      return { object: { type: 'commit', sha: state.target } }
    }
    if (method === 'GET' && endpoint === '/releases?per_page=100&page=1') return state.releases
    if (method === 'POST' && endpoint === '/releases') {
      assert.equal(data.draft, true)
      assert.equal(data.generate_release_notes, true)
      state.release = { ...data, id: 1, prerelease: false, published_at: null }
      state.releases.push(state.release)
      return state.release
    }
    if (method === 'GET' && endpoint === '/releases/1') return state.release
    if (method === 'GET' && endpoint === '/releases/1/assets?per_page=100&page=1') return state.assets
    if (method === 'PATCH' && endpoint === '/releases/1') {
      assert.equal(data.draft, false)
      assert.equal(state.release.draft, true)
      assert.equal(state.assets.length, 2)
      Object.assign(state.release, { draft: false, published_at: 'now' })
      return state.release
    }
    if (method === 'POST' && endpoint.startsWith('/releases/1/assets?name=')) {
      assert.equal(mode, 'upload')
      assert.equal(state.release.draft, true)
      const filename = decodeURIComponent(endpoint.split('=')[1])
      assert.ok(!state.assets.some(item => item.name === filename))
      if (state.fail && filename === checksumName) throw new Error('Upload failed')
      state.assets.push({
        id: id++, name: filename, state: 'uploaded', size: data.length,
        digest: 'sha256:' + hash(data), bytes: Buffer.from(data),
      })
      return
    }
    const item = state.assets.find(asset => endpoint === '/releases/assets/' + asset.id)
    assert.ok(item, method + ' ' + endpoint)
    if (method === 'DELETE') {
      assert.equal(state.release.draft, true)
      state.assets.splice(state.assets.indexOf(item), 1)
      return
    }
    assert.equal(method, 'GET')
    assert.equal(mode, 'download')
    if (state.moveTag && item.name === checksumName) state.target = 'c'.repeat(40)
    return state.corrupt === item.name ? Buffer.alloc(item.size) : item.bytes
  }
  state.run = (zip = Buffer.from('zip-A'), run = '123', checksum) => publish({
    api, sha, tag, path, zip, run, checksum: checksum ?? Buffer.from(hash(zip) + '  ' + path + '\n'),
  })
  return state
}

test('same-tag concurrency and original gates', () => {
  assert.match(workflow, /\nconcurrency:\n  group: freefall-release-\$\{\{ github.ref \}\}\n  cancel-in-progress: false\n/)
  assert.match(workflow, /tags:\n +\- 'v\*\.\*\.\*'/)
  assert.match(workflow, /permissions:\n  contents: write\n\n/)
  let previous = -1
  for (const step of ['npm ci', 'npm run check', 'Verify tag matches package version',
    './.github/actions/market-scan', 'sha256sum', 'async function publish']) {
    const index = workflow.indexOf(step)
    assert.ok(index > previous, step)
    previous = index
  }
})

test('first publication, identical replay and changed or missing published assets', async () => {
  const state = fixture()
  assert.equal(await state.run(), 'Published verified release')
  assert.deepEqual(state.writes, [
    'POST /releases', 'POST /releases/1/assets?name=' + name,
    'POST /releases/1/assets?name=' + checksumName, 'PATCH /releases/1',
  ])
  state.writes.length = 0
  assert.equal(await state.run(), 'Already published with identical assets')
  await assert.rejects(state.run(Buffer.from('zip-B')), /Asset verification failed/)
  state.assets.pop()
  await assert.rejects(state.run(), /Asset verification failed/)
  assert.deepEqual(state.writes, [])
})

for (const changed of [false, true]) {
  test('second upload fails then retry with ' + (changed ? 'changed' : 'identical') + ' ZIP', async () => {
    const state = fixture()
    state.fail = true
    await assert.rejects(state.run(), /Upload failed/)
    assert.equal(state.release.draft, true)
    assert.deepEqual(state.assets.map(item => item.name), [name])
    state.fail = false
    state.writes.length = 0
    const zip = Buffer.from(changed ? 'zip-B' : 'zip-A')
    await state.run(zip)
    assert.deepEqual(state.writes, [
      ...(changed ? ['DELETE /releases/assets/10', 'POST /releases/1/assets?name=' + name] : []),
      'POST /releases/1/assets?name=' + checksumName, 'PATCH /releases/1',
    ])
    assert.deepEqual(state.assets[0].bytes, zip)
    assert.equal(state.assets[1].bytes.toString(), hash(zip) + '  ' + path + '\n')
  })
}

test('corrupted downloads cannot publish, even with matching size and digest', async () => {
  for (const filename of [name, checksumName]) {
    const state = fixture()
    state.corrupt = filename
    await assert.rejects(state.run(), /Asset verification failed/)
    assert.equal(state.release.draft, true)
    assert.ok(!state.writes.some(write => write.startsWith('PATCH')))
  }
})

test('retry replaces a starter asset and both stale files after a rebuild', async () => {
  const state = fixture()
  state.corrupt = checksumName
  await assert.rejects(state.run(), /Asset verification failed/)
  state.corrupt = undefined
  state.assets[1].state = 'starter'
  state.writes.length = 0
  await state.run(Buffer.from('zip-B'))
  assert.deepEqual(state.writes, [
    'DELETE /releases/assets/10', 'POST /releases/1/assets?name=' + name,
    'DELETE /releases/assets/11', 'POST /releases/1/assets?name=' + checksumName,
    'PATCH /releases/1',
  ])
})

test('tag moved during verification blocks publication and preserves the draft', async () => {
  const state = fixture()
  state.moveTag = true
  await assert.rejects(state.run(), /Tag does not point/)
  assert.equal(state.release.draft, true)
  assert.equal(state.assets.length, 2)
  assert.ok(!state.writes.some(write => write.startsWith('PATCH')))
  state.target = sha
  state.moveTag = false
  state.writes.length = 0
  await state.run()
  assert.deepEqual(state.writes, ['PATCH /releases/1'])
})

test('wrong tag target and local checksum fail before writes', async () => {
  const state = fixture()
  state.target = 'c'.repeat(40)
  await assert.rejects(state.run(), /Tag does not point/)
  await assert.rejects(state.run(undefined, undefined, Buffer.from('bad')), /Invalid local checksum/)
  assert.deepEqual(state.writes, [])
})

test('other run, unrelated draft, wrong commit and ambiguous releases fail before writes', async () => {
  const state = fixture()
  state.fail = true
  await assert.rejects(state.run(), /Upload failed/)
  state.writes.length = 0
  await assert.rejects(state.run(undefined, '456'), /Unrelated draft/)
  state.release.body = 'Manual draft'
  await assert.rejects(state.run(), /Unrelated draft/)
  state.release.target_commitish = 'main'
  await assert.rejects(state.run(), /Unexpected release identity/)
  state.releases.push({ ...state.release, id: 2 })
  await assert.rejects(state.run(), /Ambiguous releases/)
  assert.deepEqual(state.writes, [])
})
