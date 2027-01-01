#!/usr/bin/env node
/** Compare two Criterion result trees and print a deterministic report. */
import { parseArgs } from 'node:util'
import { dirname, relative, sep } from 'node:path'
import { readFileSync } from 'node:fs'
import { files, main } from './performance.mjs'

export function estimates(root) {
  const values = {}
  let paths
  try {
    paths = files(root)
  } catch (error) {
    if (error.code === 'ENOENT') return values
    throw error
  }
  for (const path of paths.filter(path => path.endsWith(`${sep}estimates.json`))) {
    try {
      const mean = JSON.parse(readFileSync(path, 'utf8')).mean.point_estimate
      if (mean === null || !Number.isFinite(Number(mean))) continue
      values[relative(root, dirname(path)).split(sep).join('/') || '.'] = Number(mean)
    } catch {
      /* Ignore incomplete Criterion estimates, as before. */
    }
  }
  return values
}
export function thresholdFailures(base, current, thresholds, failOver = null) {
  const failures = []
  for (const name of Object.keys(base)
    .filter(name => name in current)
    .sort()) {
    const ratio = base[name] ? current[name] / base[name] : Infinity
    let limit = failOver
    for (const [prefix, threshold] of thresholds)
      if (name.startsWith(prefix)) limit = limit === null ? threshold : Math.min(limit, threshold)
    if (limit !== null && ratio > limit) failures.push([name, ratio])
  }
  return failures
}
await main(
  import.meta.main,
  () => {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        'fail-over': { type: 'string' },
        threshold: { type: 'string', multiple: true, default: [] },
        'fail-missing': { type: 'boolean' },
        help: { type: 'boolean' }
      }
    })
    if (values.help)
      return console.log(
        'Usage: node .github/scripts/compare-criterion.mjs BASE CURRENT [--fail-over RATIO] [--threshold PREFIX:RATIO] [--fail-missing]'
      )
    if (positionals.length !== 2)
      throw new Error(
        'Usage: node .github/scripts/compare-criterion.mjs BASE CURRENT [--fail-over RATIO] [--threshold PREFIX:RATIO] [--fail-missing]'
      )
    const ratio = value => {
      const parsed = Number(value)
      if (!value.trim() || !Number.isFinite(parsed))
        throw new Error(`Invalid threshold ratio: ${value}`)
      return parsed
    }
    const thresholds = values.threshold.map(value => {
      const separator = value.lastIndexOf(':')
      if (separator < 1) throw new Error(`Invalid threshold ${value}; expected PREFIX:RATIO`)
      return [value.slice(0, separator), ratio(value.slice(separator + 1))]
    })
    const base = estimates(positionals[0]),
      current = estimates(positionals[1])
    for (const name of Object.keys(base)
      .filter(name => name in current)
      .sort()) {
      const delta = ((base[name] ? current[name] / base[name] : Infinity) - 1) * 100
      console.log(
        `${name}: base=${base[name].toFixed(3)} ns current=${current[name].toFixed(3)} ns delta=${delta >= 0 ? '+' : ''}${delta.toFixed(2)}%`
      )
    }
    const missing = [...new Set([...Object.keys(base), ...Object.keys(current)])]
      .filter(name => !(name in base) || !(name in current))
      .sort()
    for (const name of Object.keys(base)
      .filter(name => !(name in current))
      .sort())
      console.log(`missing in current: ${name}`)
    for (const name of Object.keys(current)
      .filter(name => !(name in base))
      .sort())
      console.log(`new benchmark: ${name}`)
    const failures = thresholdFailures(
      base,
      current,
      thresholds,
      values['fail-over'] === undefined ? null : ratio(values['fail-over'])
    )
    if (failures.length || (values['fail-missing'] && missing.length)) {
      console.log('threshold failures:')
      for (const [name, ratio] of failures) console.log(`  ${name}: ${ratio.toFixed(3)}x`)
      if (values['fail-missing'])
        for (const name of missing) console.log(`  missing benchmark: ${name}`)
      process.exitCode = 1
    }
  },
  { errorExitCode: 2 }
)
