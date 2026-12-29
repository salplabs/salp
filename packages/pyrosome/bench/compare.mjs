import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export function compare(before, after) {
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  const failures = []
  const results = {}
  for (const name of ['cpu', 'gpu']) {
    const times = runs => runs.map(run => run.stats[name]?.[1])
    const old = times(before),
      current = times(after)
    if (![...old, ...current].every(Number.isFinite)) {
      failures.push('missing ' + name)
      continue
    }
    const a = median(old),
      b = median(current)
    results[name] = [a, b]
    // A single scheduling spike or a timer quantum is inconclusive.
    if (b - a > Math.max(0.2, a * 0.1) && current.every((t, i) => t > old[i])) failures.push(name)
  }
  const pixels = run => JSON.stringify([run.before, run.after])
  if ([...before, ...after].some(run => pixels(run) !== pixels(before[0]))) failures.push('pixels')
  return { results, failures }
}

export function paired(root, baseline, args) {
  const here = realpathSync(join(root, '..'))
  const there = realpathSync(join(baseline, 'packages/pyrosome/bench'))
  if (here === there) throw Error('Expected a separate previous checkout')
  for (const file of ['browser.mjs', ...readdirSync(root).map(f => 'browser/' + f)]) {
    if (!readFileSync(join(here, file)).equals(readFileSync(join(there, file))))
      throw Error('Use the same bench directory in both checkouts. Different ' + file)
  }
  const runs = new Map()
  for (let round = 0; round < 3; round++) {
    for (const dir of round === 1 ? [there, here] : [here, there]) {
      const current = dir === here
      const flags = args.filter(
        a =>
          !a.startsWith('--rounds=') && !a.startsWith('--baseline=') && (current || a !== '--guard')
      )
      const output = execFileSync(process.execPath, ['bench/browser.mjs', ...flags], {
        cwd: join(dir, '..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
        maxBuffer: 32 * 1024 * 1024
      })
      for (const line of output.trim().split('\n')) {
        const row = JSON.parse(line)
        const key = row.backend + ' ' + row.spec
        if (!runs.has(key)) runs.set(key, [[], []])
        runs.get(key)[Number(current)].push(row)
      }
    }
  }
  for (const [key, [before, after]] of runs) {
    if (before.length !== 3 || after.length !== 3) throw Error('Missing paired results for ' + key)
    const { results, failures } = compare(before, after)
    console.log(key, results, failures)
    if (failures.length) process.exitCode = 1
  }
  if (!runs.size) throw Error('No benchmark results')
}
