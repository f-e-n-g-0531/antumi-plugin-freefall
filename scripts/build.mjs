import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'
import { zipSync, strToU8 } from 'fflate'
import { PluginManifest } from '@antumi/plugin-sdk'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = PluginManifest.parse(
  JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')),
)
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
if (pkg.version !== manifest.version)
  throw new Error('package.json and manifest.json versions must match')
if (manifest.entry.main !== 'main.mjs') throw new Error('Expected main.mjs entry')
const dist = path.join(root, 'dist')
const artifact = path.join(dist, 'plugin')
await mkdir(artifact, { recursive: true })
await mkdir(path.join(artifact, 'page'), { recursive: true })
await build({
  entryPoints: [path.join(root, 'src/main.ts'), path.join(root, 'src/mcp.ts')],
  outdir: artifact,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  plugins: [{
    name: 'mcp-local-runtime',
    setup(builder) {
      builder.onResolve({ filter: /^(\.\.\/validation\/ajv-provider\.js|cross-spawn)$/ }, ({ importer }) => {
        if (!importer.split(path.sep).join('/').includes('/@modelcontextprotocol/sdk/dist/esm/')) return
        return { path: path.join(root, 'src/backend/mcpDependencies.ts') }
      })
    },
  }],
})
await build({
  entryPoints: [path.join(root, 'src/page/page.ts')],
  outfile: path.join(artifact, 'page', 'page.js'),
  bundle: true,
  format: 'iife',
  target: 'es2022',
})
await copyFile(path.join(root, 'src', 'page', 'index.html'), path.join(artifact, 'page', 'index.html'))
await copyFile(path.join(root, 'src', 'page', 'page.css'), path.join(artifact, 'page', 'page.css'))
const metadata = JSON.stringify(manifest, null, 2) + '\n'
await writeFile(path.join(artifact, 'manifest.json'), metadata)
await copyFile(path.join(root, 'src', 'driver.py'), path.join(artifact, 'driver.py'))
await copyFile(path.join(root, 'src', 'live_media.py'), path.join(artifact, 'live_media.py'))
await copyFile(path.join(root, 'src', 'live_target.py'), path.join(artifact, 'live_target.py'))
await copyFile(path.join(root, 'src', 'live_windows.py'), path.join(artifact, 'live_windows.py'))
await copyFile(path.join(root, 'src', 'adapter.py'), path.join(artifact, 'adapter.py'))
await copyFile(path.join(root, 'src', 'config.example.toml'), path.join(artifact, 'config.example.toml'))
const archive = zipSync({
  'mcp.mjs': new Uint8Array(await readFile(path.join(artifact, 'mcp.mjs'))),
  'manifest.json': strToU8(metadata),
  'main.mjs': new Uint8Array(await readFile(path.join(artifact, 'main.mjs'))),
  'driver.py': new Uint8Array(await readFile(path.join(artifact, 'driver.py'))),
  'live_media.py': new Uint8Array(await readFile(path.join(artifact, 'live_media.py'))),
  'live_target.py': new Uint8Array(await readFile(path.join(artifact, 'live_target.py'))),
  'live_windows.py': new Uint8Array(await readFile(path.join(artifact, 'live_windows.py'))),
  'adapter.py': new Uint8Array(await readFile(path.join(artifact, 'adapter.py'))),
  'config.example.toml': new Uint8Array(await readFile(path.join(artifact, 'config.example.toml'))),
  'page/index.html': new Uint8Array(await readFile(path.join(artifact, 'page', 'index.html'))),
  'page/page.css': new Uint8Array(await readFile(path.join(artifact, 'page', 'page.css'))),
  'page/page.js': new Uint8Array(await readFile(path.join(artifact, 'page', 'page.js'))),
})
const name = `${pkg.name}-${pkg.version}.zip`
await writeFile(path.join(dist, name), archive)
process.stdout.write(`Built dist/${name}\n`)

