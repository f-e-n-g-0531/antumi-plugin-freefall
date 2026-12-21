import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const client = new Client({name:'desktop-latency', version:'1'})
const path = process.argv[2] || 'dist/plugin/mcp.mjs'
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args })
  assert.ok(!r.isError, r.content.find(x=>x.type==='text')?.text)
  return JSON.parse(r.content.find(x=>x.type==='text').text)
}
async function measure(label, n, run) {
  const ms = []
  for (let i=0; i<n; i++) {
    const t = performance.now()
    await run()
    ms.push(Number((performance.now()-t).toFixed(2)))
  }
  const sorted = [...ms].sort((a,b)=>a-b)
  console.log(JSON.stringify({label,ms,median:sorted[Math.floor(n/2)]}))
}
await client.connect(new StdioClientTransport({command:process.execPath,args:[path]}))
try {
  const windows = async () => assert.ok((await call('windows')).length)
  await measure('windows cold', 1, windows)
  await measure('start',3,async()=>{ await call('liveStart'); await call('liveStop') })
  await measure('start to first frame',1,async()=>{await call('liveStart');assert.ok((await call('liveFrame')).frameSeq)})
  await measure('windows live',3,windows)
  await measure('observe',11,async()=>assert.ok((await call('liveObserve')).frameSeq))
  await measure('batch',7,async()=>{
    const r = await call('liveAct',{mode:'dry-run',lines:['move 200 120','wait 100','move 250 140'],settleMs:100})
    assert.ok(r.ok && r.completed===3)
    assert.ok((await call('liveFrame')).frameSeq>=r.frameSeq)
  })
  await call('liveStop')
} finally { await client.close() }
