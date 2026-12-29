import { fileURLToPath } from 'node:url'
import { openBrowser, servePage, pause } from './chromium.mjs'

// A real parent, a seven-line preview and an edit of their shared 1 MiB document.
// Keep garbage collection and the wait for deferred browser cleanup outside timings.
await servePage(fileURLToPath(new URL('./browser', import.meta.url)), async url => {
  const page = await openBrowser()
  const { evaluate, send } = page
  try {
    for (const gpu of [false, true]) {
      await page.load(url)
      await evaluate('bench.generate(1048576);bench.open(' + gpu + ').then(bench.goToMiddle)')
      const sample = () =>
        evaluate(`(async () => {
        const times = []
        for(let i=0;i<40;i++){
          times.push(await bench.peekCost(${gpu}))
          await bench.nextFrame()
        }
        return times
      })()`)
      const retained = async () => {
        await pause(500)
        await send('HeapProfiler.collectGarbage')
        await send('HeapProfiler.collectGarbage')
        const { usedSize, backingStorageSize } = await send('Runtime.getHeapUsage')
        const { nodes, jsEventListeners } = await send('Memory.getDOMCounters')
        return [usedSize + backingStorageSize, nodes, jsEventListeners]
      }
      await sample()
      const cold = await retained()
      // V8 keeps compiling the editor for several hundred cycles. Check both
      // initial growth and the steady state, including listeners and DOM nodes.
      for (let i = 0; i < 8; i++) await sample()
      const before = await retained()
      console.log(
        'warm-up bytes/nodes/listeners',
        before.map((n, j) => n - cold[j])
      )
      if (
        before[0] > cold[0] + 512 * 1024 ||
        before[1] > cold[1] + 400 ||
        before[2] > cold[2] + 100
      )
        throw Error('preview objects accumulated during warm-up')
      const rows = []
      for (let i = 0; i < 3; i++) {
        rows.push(...(await sample()))
        const after = await retained()
        console.log(
          gpu ? 'GPU' : 'DOM',
          rows.length,
          'closed bytes/nodes/listeners',
          after.map((n, j) => n - before[j])
        )
        if (
          after[0] > before[0] + 96 * 1024 ||
          after[1] > before[1] + 400 ||
          after[2] > before[2] + 100
        )
          throw Error('preview objects accumulated')
      }
      for (const [i, name] of ['preview', 'activate', 'edit'].entries()) {
        const t = rows.map(r => r[i]).sort((a, b) => a - b)
        console.log(name, 'ms median/p95/max', t[60], t[113], t[119])
        if (t[60] > [0.6, 2, 0.5][i]) process.exitCode = 1
      }
      await evaluate('bench.close()')
      const empty = await retained()
      await evaluate('bench.generate(20971520);bench.open(' + gpu + ').then(bench.goToMiddle)')
      const large = await retained()
      await evaluate('bench.switchToSmall()')
      const small = await retained()
      console.log(
        '20 MiB active / switched, heap and backing bytes',
        large[0] - empty[0],
        small[0] - empty[0]
      )
      if (small[0] - empty[0] > 1400000) throw Error('previous document retained by a reused view')
      await evaluate('bench.close()')
    }
  } finally {
    await page.close()
  }
})
