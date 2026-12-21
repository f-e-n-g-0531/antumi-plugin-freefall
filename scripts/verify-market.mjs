import assert from 'node:assert/strict'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import pkg from '../package.json' with { type: 'json' }

const market = resolve(process.argv[2] ?? 'dist/antumi-plugins', 'market')
const load = file => import(pathToFileURL(resolve(market, file)).href)
const { scanPackage } = await load('scan.mjs')
const { renderMarkdown } = await load('scan-report.mjs')
const { entryFrom, manifestOf } = await load('entry.mjs')
const asset = pkg.name + '-' + pkg.version + '.zip'
const bytes = await readFile(resolve('dist', asset))
const report = scanPackage(bytes)
const markdown = renderMarkdown(report)
console.log(markdown)
await writeFile('dist/scan.md', markdown)
await writeFile('dist/scan.json', JSON.stringify(report, null, 2) + '\n')
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown)

// Build the candidate entry locally. The official generator rejects blocking
// findings and malformed metadata before anything can reach the market.
const manifest = manifestOf(bytes)
assert.ok(manifest.translations?.en?.description?.trim(), 'Missing English description')
const { entry } = entryFrom({
  repository: 'f-e-n-g-0531/antumi-plugin-freefall', tag: 'v' + pkg.version,
  asset, manifest, bytes, report, today: new Date().toISOString().slice(0, 10),
})
assert.equal(entry.version, pkg.version)
assert.equal(entry.sha256, report.package.sha256)

// Keep all findings visible. Only the documented settings page and SDK
// warning are expected. Reject new locations, extra occurrences and scripts.
const expected = new Set([
  'host/unknown-method|page/page.js|getSettings',
  'host/unknown-method|page/page.js|saveSettings',
  'host/unknown-method|page/page.js|testConnection',
  'network/mentioned-host|mcp.mjs|https://github.com',
  'package/markup-script|page/index.html|',
])
for (const finding of report.findings) {
  assert.equal(finding.severity, 'review')
  assert.ok(expected.delete(finding.key) && finding.count === 1, 'Unexpected finding ' + finding.key)
  if (finding.rule === 'network/mentioned-host')
    assert.ok(finding.excerpt.includes('https://github.com/modelcontextprotocol/modelcontextprotocol/issues/986)'))
}
const archive = unzipSync(bytes)
const html = strFromU8(archive['page/index.html'])
assert.deepEqual(html.match(/<script\b[^>]*>/gi), ['<script defer src="page.js">'])
assert.ok(html.includes('<script defer src="page.js"></script>') && archive['page/page.js'])
console.log('Market entry validated locally for', entry.id, entry.version)
