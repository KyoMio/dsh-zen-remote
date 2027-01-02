#!/usr/bin/env node
import { runCli } from '../lib/cli/main.js'

let builtInAdapters = []
try {
  const mod = await import('../lib/adapters/index.js')
  if (Array.isArray(mod.ADAPTERS)) builtInAdapters = mod.ADAPTERS
} catch {
  builtInAdapters = []
}

const code = await runCli(process.argv.slice(2), { builtInAdapters })
if (code !== 0) process.exitCode = code
