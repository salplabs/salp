// A continuous animation without API interception. The regular stress suite
// still measures startup, GPU pass times, submissions, uploads and draws.
import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from '@salpland/pegea/bench'

// End while both outputs are still visible. The stress camera moves
// one block per frame and leaves the terrain at frame 1024.
const frames = 480
const split = 120
const root = fileURLToPath(new URL('browser', import.meta.url))
await servePage(root, async url => {
  for (const kind of ['combinedGpu', 'combinedFlat', 'combinedMask']) {
    const browser = await openBrowser({ scale: 1 })
    try {
      await browser.load(url, '!!window.stress')
      const run = browser.evaluate(`stress("gpu","${kind}",50000,${frames},true,false,true)`)
      const wait = key =>
        Promise.race([
          run,
          browser.evaluate(
            `new Promise(resolve=>{function poll(){if(window.${key})resolve(true);else requestAnimationFrame(poll)}poll()})`
          )
        ])
      await wait('startTrace')
      await browser.send('HeapProfiler.startSampling', {
        samplingInterval: 4096,
        includeObjectsCollectedByMinorGC: true,
        includeObjectsCollectedByMajorGC: true
      })
      await browser.evaluate(`new Promise(resolve=>{
        startTrace()
        let n=${split}
        function count(){if(--n)requestAnimationFrame(count);else resolve(true)}
        requestAnimationFrame(count)
      })`)
      const initial = await browser.send('HeapProfiler.getSamplingProfile')
      await wait('endTrace')
      const { profile } = await browser.send('HeapProfiler.stopSampling')
      await browser.evaluate('endTrace()')
      const { rows, before, after } = await run
      if (rows.length !== frames || before.every(([hash], i) => hash === after[i][0]))
        throw Error('Missing animation')
      const bytes = p => p.samples.reduce((sum, sample) => sum + sample.size, 0)
      const total = bytes(profile)
      const early = bytes(initial.profile)
      console.log(kind, {
        frames,
        bytesPerFrame: Math.round(total / frames),
        initial: Math.round(early / split),
        sustained: Math.round((total - early) / (frames - split))
      })
    } finally {
      await browser.close()
    }
  }
})
