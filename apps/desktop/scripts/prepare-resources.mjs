#!/usr/bin/env node
/** Stage the resources required by both Tauri hooks and direct Cargo checks. */
import { join } from 'node:path'
import { fetchCrates } from '../../../.github/scripts/fetch-crates.mjs'
import { ROOT, run } from '../../../.github/scripts/commands.mjs'

/** Tauri bundles the data and its attribution using the resource patterns. */
export function prepareResources() {
  fetchCrates()
  // Comes first because it links the data, whose licenses the agent host ships.
  run('cargo', ['bedrock-data', '--out-dir', join(ROOT, 'target/bedrock-data')])
  run(process.execPath, ['packages/agent-host/scripts/package.mjs'])
}

if (import.meta.main) {
  try {
    prepareResources()
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 1
  }
}
