#!/usr/bin/env node
/** Alternate baseline/candidate executables and retain every raw sample. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, writeSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

// Probe signatures are 64-bit hashes. Preserve their exact integer values when
// reading and writing JSON, instead of rounding them to JavaScript numbers.
export function parseRow(line) {
  return JSON.parse(line, (key, value, context) =>
    key === 'signature' && typeof value === 'number' ? BigInt(context.source) : value)
}

export function encodeRow(row) {
  return JSON.stringify(row, (_key, value) =>
    typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value)
}

function median(values) {
  assert(values.length > 0, 'No benchmark observations')
  values.sort((left, right) => left - right)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

export function summarize(rows, session) {
  const cases = session ? ['session'] : ['ordinary_10k', 'minified_256k', 'minified_1m']
  return cases.map(caseName => {
    const group = rows.filter(row => row.case === caseName)
    for (const key of ['signature', 'matches', ...(session ? [] : ['previewBytes'])]) {
      assert.equal(new Set(group.map(row => row[key])).size, 1, `${caseName}: ${key} output mismatch`)
    }
    const metric = session ? 'latestMs' : 'ms'
    const baseline = median(group.filter(row => row.version === 'baseline').map(row => row[metric]))
    const candidate = median(group.filter(row => row.version === 'candidate').map(row => row[metric]))
    return { case: caseName, baseline, candidate, improvementPercent: (1 - candidate / baseline) * 100 }
  })
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${command} failed (${result.signal ?? result.status}): ${result.stderr}`)
  return result.stdout
}

function compilerLoad() {
  const loads = run('ps', ['-ww', '-A', '-o', 'pcpu=', '-o', 'comm='])
    .split(/\r?\n/u)
    .flatMap(line => {
      const fields = /^\s*(\S+)\s+(.+)$/u.exec(line)
      return fields && ['cargo', 'rustc', 'rust-lld', 'cc', 'clang'].includes(basename(fields[2].trim()))
        ? [Number(fields[1])] : []
    })
  return { compilerCpuPercent: loads.reduce((sum, load) => sum + load, 0), compilerProcesses: loads.length }
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      session: { type: 'boolean', default: false },
      'native-root': { type: 'string' },
      pairs: { type: 'string', default: '5' },
      output: { type: 'string' },
    },
  })
  assert(positionals.length === 2 && values.output,
    'Usage: node compare.mjs BASELINE CANDIDATE --output FILE [--session] [--native-root DIR] [--pairs N]')
  const pairs = Number(values.pairs)
  assert(Number.isSafeInteger(pairs) && pairs > 0, '--pairs must be a positive integer')
  const executables = { baseline: resolve(positionals[0]), candidate: resolve(positionals[1]) }
  const cases = values.session ? ['session'] : ['ordinary_10k', 'minified_256k', 'minified_1m']
  const rows = []
  const output = openSync(values.output, 'w')
  try {
    for (const caseName of cases) {
      for (let pair = 0; pair < pairs; pair++) {
        for (const version of pair % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']) {
          const args = values.session
            ? values['native-root'] ? [resolve(values['native-root'])] : []
            : [caseName, '5']
          const load = compilerLoad()
          for (const line of run(executables[version], args).split(/\r?\n/u).filter(Boolean)) {
            const row = { version, pair, case: caseName, ...load, ...parseRow(line) }
            rows.push(row)
            writeSync(output, `${encodeRow(row)}\n`)
          }
        }
      }
    }
  } finally {
    closeSync(output)
  }
  for (const result of summarize(rows, values.session)) console.log(JSON.stringify(result))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main()
