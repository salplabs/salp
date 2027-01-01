#!/usr/bin/env node
/** Promote performance enforcement after consecutive passing runs. */
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { main, writeJson } from './performance.mjs'

export function updateState(path, result, required = 3, force = false) {
  let state
  try {
    state = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    state = {}
  }
  const previous = Number.isInteger(state?.consecutive_passes) ? state.consecutive_passes : 0
  const passes = result === 0 ? previous + 1 : 0
  writeJson(path, { consecutive_passes: passes })
  return force || previous >= required || passes >= required
}
await main(import.meta.main, () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      result: { type: 'string' },
      required: { type: 'string', default: '3' },
      force: { type: 'boolean' },
      help: { type: 'boolean' }
    }
  })
  if (values.help)
    return console.log(
      'Usage: node .github/scripts/performance-stability.mjs STATE --result 0|1 [--required 3] [--force]'
    )
  if (positionals.length !== 1 || !['0', '1'].includes(values.result))
    throw new Error(
      'Usage: node .github/scripts/performance-stability.mjs STATE --result 0|1 [--required 3] [--force]'
    )
  const required = Number(values.required)
  if (!Number.isInteger(required) || required < 0)
    throw new Error('required must be an integer at least 0')
  const enforce = updateState(positionals[0], Number(values.result), required, values.force)
  console.log(enforce ? 'enforce' : 'report')
  if (enforce && values.result === '1') process.exitCode = 1
})
