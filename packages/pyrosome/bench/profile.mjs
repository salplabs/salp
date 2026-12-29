import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from '@salpland/pegea/bench'
const root = fileURLToPath(new URL('browser', import.meta.url))
const start = {
  samplingInterval: 4096,
  includeObjectsCollectedByMinorGC: true,
  includeObjectsCollectedByMajorGC: true
}
function sites(profile) {
  const result = {}
  function walk(n, parent = '') {
    const f = n.callFrame
    const name = f.functionName || '(anonymous)'
    const key =
      name + ' ' + f.url.split('/').pop().split('-')[0] + ':' + f.lineNumber + ' <- ' + parent
    if (n.selfSize) result[key] = (result[key] ?? 0) + n.selfSize
    n.children?.forEach(c => walk(c, name))
  }
  walk(profile.head)
  return result
}
await servePage(root, async url => {
  for (const mode of process.argv.length > 2
    ? process.argv.slice(2)
    : ['cold', 'playback', 'driver']) {
    if (!['cold', 'playback', 'driver'].includes(mode)) throw Error('Unknown probe')
    const browser = await openBrowser({ scale: 1 })
    const { send, evaluate } = browser
    try {
      await browser.load(url, '!!window.stress')
      const cold = mode === 'cold'
      const sample = () => send('HeapProfiler.startSampling', start)
      if (cold) await sample()
      const run = evaluate(
        `stress("gpu","combinedGpu",50000,${cold ? 1 : 480},true,false,true,false,null,"${mode}")`
      )
      const wait = key =>
        Promise.race([
          run,
          evaluate(
            `new Promise(resolve=>{function poll(){if(window.${key})resolve(true);else requestAnimationFrame(poll)}poll()})`
          )
        ])
      if (cold) {
        await wait('firstDraw')
        const { profile } = await send('HeapProfiler.stopSampling')
        const heap = await send('Runtime.getHeapUsage')
        const setup = await evaluate('firstDraw();coldStats')
        console.log(JSON.stringify({ mode, setup, heap, sites: sites(profile) }))
      }
      await wait('startTrace')
      if (!cold) await sample()
      await evaluate(
        cold
          ? 'startTrace()'
          : `new Promise(resolve=>{
 startTrace()
 let n=120
 function count(){if(--n)requestAnimationFrame(count);else resolve(true)}
 requestAnimationFrame(count)
 })`
      )
      const initial = !cold && (await send('HeapProfiler.getSamplingProfile'))
      await wait('endTrace')
      if (!cold) {
        const { profile } = await send('HeapProfiler.stopSampling')
        const bytes = p => p.samples.reduce((sum, s) => sum + s.size, 0)
        const total = bytes(profile),
          first = bytes(initial.profile)
        const early = sites(initial.profile),
          all = sites(profile)
        const sustained = Object.fromEntries(
          Object.entries(all).map(([k, v]) => [k, v - (early[k] ?? 0)])
        )
        console.log(
          JSON.stringify({
            mode,
            bytesPerFrame: [first / 120, (total - first) / 360, total / 480],
            early,
            sustained
          })
        )
      }
      await evaluate('endTrace()')
      const result = await run
      if (
        !cold &&
        (result.rows.length !== 480 ||
          result.before.every(([hash], i) => hash === result.after[i][0]))
      )
        throw Error('Missing frames')
    } finally {
      await browser.close()
    }
  }
})
