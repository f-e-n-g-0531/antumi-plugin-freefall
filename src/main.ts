import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { commands } from './entries/commands.js'
import { pages } from './entries/pages.js'
import { stopAll } from './entries/runtime.js'

process.stdin.on('end', stopAll)

runPlugin({ manifest, pages, commands })
