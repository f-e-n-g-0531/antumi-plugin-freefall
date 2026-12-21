/**
 * Antumi plugin entry. Declares the settings page and plugin commands;
 * command/page implementations live in src/entries, engines in src/backend
 * and the core modules. One process serves one host call.
 */
import './backend/mcpDependencies.js'
import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { commands } from './entries/commands.js'
import { pages } from './entries/pages.js'
import { stopAll } from './entries/runtime.js'

process.stdin.on('end', stopAll)

runPlugin({ manifest, pages, commands })
