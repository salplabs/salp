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
const cases = (
  process.env.CASES ??
  'particles:10000 particles:50000 crowd:50000 model:10000 model:50000 world:524288 combined:50000'
).split(' ')
const runs = []
await servePage(root, async url => {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser({ scale: 1 })
    try {
      await browser.load(url, 'window.bench?.isReady && !!window.stress')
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
            await wait('endTrace')
            const { profile } = await send('HeapProfiler.stopSampling')
            await browser.evaluate('endTrace();window.endTrace=null')
            const result = await trace
            const closed = await heap()
            const stats = {}
            for (const name in result.rows[0]) {
              const values = result.rows.map(row => row[name]).sort((a, b) => a - b)
              stats[name] = [0.5, 0.95, 1].map(q => +values[Math.ceil(frames * q) - 1].toFixed(3))
            }
            const report = {
              backend,
              rate,
              spec,
              open: result.open,
              before: result.before,
              after: result.after,
              stats,
              sampledBytesPerFrame: Math.round(
                profile.samples.reduce((sum, s) => sum + s.size, 0) / frames
              ),
              base,
              peak,
              closed
            }
            console.log(JSON.stringify(process.env.RAW ? { ...report, rows: result.rows } : report))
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
