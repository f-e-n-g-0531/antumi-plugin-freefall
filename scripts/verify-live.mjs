import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { readFile, unlink } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'plugin', 'mcp.mjs');
const transport = new StdioClientTransport({
  command: 'node',
  args: ['--disallow-code-generation-from-strings', entry],
  stderr: 'pipe',
});
transport.stderr?.on('data', (d) => process.stderr.write('[mcp] ' + d));
const client = new Client({ name: 'verify', version: '0.0.1' });
await client.connect(transport, { timeout: 15000 });
const { tools } = await client.listTools();
console.log('tools:', tools.map((t) => t.name).join(','));
const call = async (name, args = {}) => {
  const r = await client.callTool({name, arguments: args})
  if (r.isError) throw Error(r.content[0].text)
  return JSON.parse(r.content.find(c => c.type === 'text').text)
}
try {
  await Promise.all([call('liveStart'), call('liveStart')])
  const status = await call('liveStatus')
  assert.equal(status.running, true)
  assert.ok(!('controlPort' in status))
  const [large, info, recording] = await Promise.all([
    client.callTool({name:'liveFrame', arguments:{}}), call('liveObserve'), call('liveRecording'),
  ])
  assert.equal(large.content[0].mimeType, 'image/jpeg')
  assert.ok(info.frameSeq > 0)
  assert.equal(recording.state, 'idle')
  const first = await call('liveObserve')
  assert.ok(first.frameSeq > 0 && first.geometry.frameWidth > 0)
  const monitors = await call('liveDisplay')
  assert.equal(monitors.selected, 1)
  await assert.rejects(call('liveDisplay', {index:monitors.displays.length+1}), /display/)
  for (const d of [...monitors.displays].reverse()) {
    const selected = await call('liveDisplay', {index:d.index})
    assert.equal(selected.geometry.display, d.id)
    assert.ok(selected.seq > first.frameSeq)
  }
  console.log('Displays checked:', monitors.displays.length)
  const ack = await client.callTool({name:'liveAct',arguments:{mode:'dry-run',lines:['move 12 12'],returnFrame:true}})
  assert.equal(ack.content[1]?.mimeType,'image/jpeg')
  assert.ok((await call('liveStatus')).lastResult.length < 500)
  await assert.rejects(call('liveAct',{lines:['hold ctrl']}),/release/)
  await assert.rejects(call('liveAct',{lines:['move 12 12'],targetHwnd:'ABC'}),/targetPid/)
  const region = { x: 10, y: 12, width: 80, height: 46 }
  const frame = await client.callTool({name: 'liveFrame', arguments: {}})
  assert.equal(frame.content[0].mimeType, 'image/jpeg')
  const crop = await client.callTool({name: 'liveCapture', arguments: {region}})
  assert.equal(crop.content[0].mimeType, 'image/png')
  const saved = await call('liveCapture', {region, save:true})
  try {
    const png = await readFile(saved.path)
    assert.equal(png.readUInt32BE(16), saved.pixels.width)
    assert.equal(png.readUInt32BE(20), saved.pixels.height)
  } finally { await unlink(saved.path) }
  await assert.rejects(call('liveCapture', {region:{...region,x:first.geometry.frameWidth}}), /outside/)
  await assert.rejects(call('liveAct',{lines:['move 12 12','scroll down 4'],mode:'dry-run'}), /line 2/)
  const started = await call('liveRecord',{region,seconds:2,fps:8})
  assert.equal(started.state, 'recording')
  await assert.rejects(call('liveDisplay',{index:1}),/recording/)
  await assert.rejects(call('liveRecord',{region}), /already/)
  const result = await call('liveAct',{mode:'dry-run',lines:['click 12 12','wait 400','click 16 18'],settleMs:100})
  console.log('batch',result)
  assert.ok(result.ok && result.completed === 3 && result.frameSeq > first.frameSeq)
  for(let i=0;i<40;i++){
    const rec = await call('liveRecording')
    if(rec.state==='done'){
      try {
        assert.ok(rec.frames > 1)
        assert.equal((await readFile(rec.path)).subarray(0,3).toString(),'GIF')
        console.log('GIF frames',rec.frames)
      } finally { await unlink(rec.path) }
      break
    }
    assert.notEqual(rec.state,'error',rec.error)
    assert.ok(i<39)
    await wait(150)
  }
  if (process.platform === 'win32') {
    const blocked = await call('liveAct',{mode:'drive',targetPid:2147483647,lines:['move 30 30']})
    console.log('guard',blocked)
    assert.equal(blocked.reason,'target_changed')
  }
  await assert.rejects(call('liveAct',{mode:'dry-run', lines:['wait 10000','wait 10000','wait 3000']}),/timeout/)
  const pending = call('liveAct',{mode:'drive', targetPid:process.platform==='win32'?2147483647:undefined, lines:['wait 3000','wait 50']}).catch(() => null)
  await wait(80)
  await assert.rejects(call('liveMode',{mode:'dry-run'}),/执行/)
  await Promise.all([call('liveStop'),call('liveStop')])
  assert.ok(!(await pending)?.ok)
  const starting = call('liveStart').catch(() => null)
  await wait(60)
  await call('liveStop')
  assert.equal(await starting, null)
  await call('liveStart')
  await call('liveStop')
  assert.equal((await call('liveStatus')).running,false)
  console.log('verified live')
} finally { await client.close() }
