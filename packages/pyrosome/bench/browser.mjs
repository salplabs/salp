import { paired, structuralFailures } from './compare.mjs'
import { fileURLToPath } from 'node:url'
import { median, openBrowser, servePage } from '@salpland/pegea/bench'
const root = fileURLToPath(new URL('browser', import.meta.url))
const rounds = Number(
  process.argv.find(arg => arg.startsWith('--rounds='))?.slice(9) ??
    (process.argv.includes('--stress') ? 1 : 5)
)
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('Expected positive --rounds')
const stress = process.argv.includes('--stress')
const frames = Number(process.env.FRAMES ?? 40)
const rate = Number(process.env.RATE ?? 1)
const guard = process.argv.includes('--guard')
if (!Number.isInteger(frames) || frames < 1 || frames > 256) throw Error('Expected 1–256 frames')
const cases = (
  process.env.CASES ??
  'studio:50000 model:10000 model:50000 sparse:50000 worker:50000 particles:10000 particles:50000 world:524288 voxel:262144 combined:50000'
).split(' ')
const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.slice(11)
if (baseline) {
  if (!guard || !stress) throw Error('Use --stress --guard with --baseline')
  paired(root, baseline, process.argv.slice(2))
} else await run()

async function run() {
  if (guard)
    console.error(
      'Checking structural limits. Supply --baseline=<previous checkout> for paired timing and pixel checks.'
    )
  const runs = []
  await servePage(root, async url => {
    for (let round = 0; round < rounds; round++) {
      const browser = await openBrowser({ scale: 1 })
      try {
        await browser.load(url, 'window.bench?.isReady && !!window.stress')
        if (round === 0 && !stress) {
          const references = []
          for (const backend of ['gl', 'gpu', 'fail'])
            for (const aa of [false, true]) {
              await browser.load(url + '?check=' + backend + aa, '!!window.checkConsumers')
              if (backend !== 'gl' && !(await browser.evaluate('!!navigator.gpu'))) continue
              const result = await browser.evaluate('checkConsumers("' + backend + '",' + aa + ')')
              if (backend === 'gl') references[+aa] = JSON.stringify(result)
              else if ((!aa || backend === 'fail') && references[+aa] !== JSON.stringify(result))
                throw Error('Different full frames for ' + backend)
              console.log('consumers', backend, aa, result)
            }
          await browser.load(url, 'window.bench?.isReady && !!window.stress')
        }
        if (stress) {
          const send = browser.send
          await send('Emulation.setCPUThrottlingRate', { rate })
          for (const backend of (process.env.BACKENDS ?? 'gpu gl').split(' ')) {
            await browser.load(url + '?' + backend, 'window.bench?.isReady && !!window.stress')
            if (backend === 'gpu' && !(await browser.evaluate('!!navigator.gpu'))) continue
            await browser.evaluate('install("' + backend + '")')
            const heap = async () => {
              await send('HeapProfiler.collectGarbage')
              return send('Runtime.getHeapUsage')
            }
            for (const spec of cases) {
              const [kind, size] = spec.split(':')
              const base = await heap()
              const trace = browser.evaluate(
                'stress("' +
                  backend +
                  '","' +
                  kind +
                  '",' +
                  Number(size) +
                  ',' +
                  frames +
                  ',' +
                  process.argv.includes('--aa') +
                  ',' +
                  process.argv.includes('--loss') +
                  ',' +
                  process.argv.includes('--shared') +
                  ',' +
                  process.argv.includes('--readback') +
                  ')'
              )
              const wait = key =>
                Promise.race([
                  trace,
                  browser.evaluate(
                    'new Promise(resolve=>{function poll(){if(window.' +
                      key +
                      ')resolve(true);else requestAnimationFrame(poll)}poll()})'
                  )
                ])
              await wait('startTrace')
              const peak = await send('Runtime.getHeapUsage')
              await send('HeapProfiler.startSampling', {
                samplingInterval: 8192,
                includeObjectsCollectedByMinorGC: true,
                includeObjectsCollectedByMajorGC: true
              })
              await browser.evaluate('startTrace();window.startTrace=null')
              let done = false
              const end = wait('endTrace').then(() => {
                done = true
              })
              while (!done) {
                await Promise.race([end, new Promise(resolve => setTimeout(resolve, 50))])
                const sample = await send('Runtime.getHeapUsage')
                for (const key in sample) peak[key] = Math.max(peak[key], sample[key])
              }
              const { profile } = await send('HeapProfiler.stopSampling')
              const live = await heap()
              await browser.evaluate('endTrace();window.endTrace=null')
              const result = await trace
              const closed = await heap()
              const stats = {}
              for (const name in result.rows[0]) {
                const values = result.rows.map(row => row[name]).sort((a, b) => a - b)
                stats[name] = [0.5, 0.95, 1].map(q => +values[Math.ceil(frames * q) - 1].toFixed(3))
              }
              if (
                process.argv.includes('--shared') &&
                backend === 'gpu' &&
                stats.submissions[2] !== 1
              )
                throw Error('Expected one display submission per frame')
              const sites = new Map()
              function visit(node) {
                const { url, functionName, lineNumber } = node.callFrame
                const site =
                  (url.split('/').pop()?.split('?')[0] || 'browser') +
                  ':' +
                  (lineNumber + 1) +
                  ' ' +
                  functionName
                if (node.selfSize) sites.set(site, (sites.get(site) ?? 0) + node.selfSize)
                for (const child of node.children) visit(child)
              }
              visit(profile.head)
              const report = {
                backend,
                allocationSites: [...sites]
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 8)
                  .map(([name, size]) => [name, Math.round(size / frames)]),
                rate,
                spec,
                open: result.open,
                opening: result.opening,
                before: result.before,
                after: result.after,
                fingerprints: result.fingerprints,
                stats,
                sampledBytesPerFrame: Math.round(
                  profile.samples.reduce((sum, s) => sum + s.size, 0) / frames
                ),
                base,
                peak,
                live,
                closed
              }
              if (guard) {
                const failures = structuralFailures(report)
                if (failures.length) {
                  console.error(backend, spec, failures)
                  process.exitCode = 1
                }
              }
              console.log(
                JSON.stringify(process.env.RAW ? { ...report, rows: result.rows } : report)
              )
            }
          }
          continue
        }
        for (const backend of round % 2 ? ['gpu', 'gl'] : ['gl', 'gpu']) {
          const result = await browser.evaluate(`window.bench('${backend}')`)
          console.log(backend, round + 1, result)
          if (result) runs.push({ backend, ...result })
        }
      } finally {
        await browser.close()
      }
    }
  })
  if (!stress)
    for (const backend of ['gl', 'gpu']) {
      const samples = runs.filter(run => run.backend === backend)
      if (!samples.length) {
        console.warn(backend, 'unavailable')
        if (backend === 'gl') process.exitCode = 1
        continue
      }
      for (const name of ['openMs', 'submitP50', 'submitP95', 'submitP99', 'intervalP95']) {
        console.log(backend, name, median(samples.map(sample => sample[name])).toFixed(3), 'ms')
      }
    }
}
