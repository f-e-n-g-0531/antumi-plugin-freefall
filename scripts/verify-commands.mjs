import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

for (const command of ['listTasks', 'listWindows']) {
  const output = execFileSync(process.execPath, ['scripts/drive-protocol.mjs', command], {
    encoding: 'utf8', windowsHide:true, timeout: 15000, stdio:['ignore','pipe','pipe'],
  })
  const result = JSON.parse(output.split('COMMAND_RESULT ')[1])
  assert.match(result.notice, command === 'listTasks' ? /没有任务/ : /pid=\d+/)
  console.log(command, 'OK')
}
