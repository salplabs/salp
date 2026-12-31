import { fileURLToPath } from 'node:url'
import { median, openBrowser, servePage } from '@salplabs/pegea/bench'

await servePage(fileURLToPath(new URL('hints', import.meta.url)), async url => {
  const page = await openBrowser()
  const heap = async () => {
    await page.send('HeapProfiler.collectGarbage')
    return page.metric('JSHeapUsedSize')
  }
  try {
    await page.load(url, '!!window.measure')
    const run = density => page.evaluate(`measure(${density})`)
    for (let i = 0; i < 10; i++) await run(1)
    await page.evaluate('clear()')
    const initial = await heap()
    for (const density of [1, 10]) {
      const values = []
      let last
      for (let i = 0; i < 50; i++) {
        last = await run(density)
        values.push(last.ms)
      }
      values.sort((a, b) => a - b)
      const retained = (await heap()) - initial
      console.log({
        density,
        requested: last.count,
        shown: last.shown,
        median: median(values),
        p95: values[47],
        max: values.at(-1),
        retained
      })
      if (
        last.count > 170 * density ||
        last.shown > 512 ||
        (density === 1 && (values[47] > 0.25 || retained > 131072))
      )
        process.exitCode = 1
    }
    await page.evaluate('clear()')
    console.log('After clear', (await heap()) - initial)
  } finally {
    await page.close()
  }
})
