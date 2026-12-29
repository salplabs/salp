import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

// Alternate which arm goes first. A fresh copy of the old browser in both
// slots of the control pair measures scheduling variation in the same order.
export function plan(random = Math.random) {
  const order = []
  const start = random() < 0.5
  for (let round = 0; round < 3; round++) {
    const pair = start === (round % 2 === 0) ? [0, 1] : [1, 0]
    const control = pair.map(slot => slot + 2)
    order.push(...(random() < 0.5 ? [...pair, ...control] : [...control, ...pair]))
  }
  return order
}

export function structuralFailures(report) {
  const { spec, stats } = report
  const [kind, size] = spec.split(':')
  const failures = []
  if ((spec === 'particles:50000' || spec === 'burst:50000') && stats.bytes[2] > 601000)
    failures.push('particle stream')
  // CDP misses the page-rounded Wasm allocation. Check the actual producer
  // buffers for standalone particles and for the same producers under load.
  if (size === '50000' && ['particles', 'burst', 'combined', 'combinedBurst'].includes(kind)) {
    const limit = kind === 'particles' || kind === 'combined' ? 4194304 : 600224
    if (!(report.opening.initial.streamBuffers <= limit)) failures.push('producer storage')
  }
  // Four direct batches including position columns, sorting scratch and
  // image data. Even one extra 17-float staging stream exceeds this ceiling.
  if (
    spec === 'burst:50000' &&
    report.live.backingStorageSize - report.base.backingStorageSize > 3000000
  )
    failures.push('burst storage')
  if (spec === 'model:50000' || (kind.startsWith('studio') && size === '50000')) {
    const studio = kind.startsWith('studio')
    if (!(report.opening.initial.bufferBytes <= (studio ? 6450000 : 6520000)))
      failures.push('box storage')
    if (studio && !(report.opening.initial.edit <= 4)) failures.push('first edit')
    if (studio && stats.bytes[2] > 48400) failures.push('box edit')
  }
  if (spec === 'sparse:50000' && (stats.bytes[2] > 1024 || stats.cpu[1] > 1))
    failures.push('sparse pose')
  if (
    (spec === 'particles:50000' || spec === 'burst:50000') &&
    (stats.sort[1] > 3 || report.sampledBytesPerFrame > 100000)
  )
    failures.push('blend sort')
  if (
    kind.startsWith('studio') &&
    Number(size) >= 2000 &&
    report.opening.transfer?.packed !== Number(size)
  )
    failures.push('mirrored box transfer')
  if (kind === 'worker' && Number(size) <= 50000 && report.opening.post > 4)
    failures.push('worker dispatch')
  if (stats.controller?.[1] > 0.5) failures.push('controller evaluation')
  if (!stats.gpu) failures.push('missing GPU timing')
  return failures
}

export function compare(before, after, controlA, controlB) {
  const arms = [before, after, controlA, controlB]
  if (arms.some(arm => arm.length !== 3)) throw Error('Expected three complete pairs and controls')
  const failures = []
  const results = {}
  for (const name of ['cpu', 'gpu']) {
    const times = arms.map(runs => runs.map(run => run.stats[name]?.[1]))
    if (!times.flat().every(Number.isFinite)) {
      failures.push('missing ' + name)
      continue
    }
    const [old, current, a, b] = times
    const noise = Math.max(...a.map((t, i) => Math.abs(t - b[i])))
    const change = median(current) - median(old)
    // Reject only repeatable losses outside the entire control spread.
    results[name] = {
      before: median(old),
      after: median(current),
      control: [median(a), median(b)],
      noise
    }
    if (change > Math.max(0.2, 0.1 * median(old), noise) && current.every((t, i) => t > old[i]))
      failures.push(name)
  }
  const pixels = run => JSON.stringify([run.before, run.after])
  if (arms.flat().some(run => pixels(run) !== pixels(before[0]))) failures.push('pixels')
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
  for (const arm of plan()) {
    const current = arm === 1
    const flags = args.filter(
      a => !a.startsWith('--rounds=') && !a.startsWith('--baseline=') && a !== '--guard'
    )
    const started = Date.now()
    const output = execFileSync(process.execPath, ['bench/browser.mjs', ...flags], {
      cwd: join(current ? here : there, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 32 * 1024 * 1024
    })
    for (const line of output.trim().split('\n')) {
      const row = JSON.parse(line)
      const key = row.backend + ' ' + row.spec
      if (!runs.has(key)) runs.set(key, [[], [], [], []])
      runs.get(key)[arm].push(row)
      if (process.env.RAW) console.log(JSON.stringify({ arm, started, ended: Date.now(), ...row }))
    }
  }
  for (const [key, arms] of runs) {
    const { results, failures } = compare(...arms)
    for (const reason of new Set(arms[1].flatMap(structuralFailures))) failures.push(reason)
    console.log(JSON.stringify({ key, results, failures }))
    if (failures.length) process.exitCode = 1
  }
  if (!runs.size) throw Error('No benchmark results')
}
