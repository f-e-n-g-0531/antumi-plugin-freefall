import { readFileSync, writeFileSync } from 'node:fs'
const p = new URL('../src/main.ts', import.meta.url)
let s = readFileSync(p, 'utf8')
if (s.includes("-eq 'Freefall brain'")) {
  s = s.replace("-eq 'Freefall brain'", "-like '*Freefall brain*'")
  writeFileSync(p, s)
  console.log('FIXED')
} else {
  console.log('ALREADY or NOT FOUND: ' + (s.includes("-like '*Freefall brain*'") ? 'ALREADY' : 'NOT FOUND'))
}
