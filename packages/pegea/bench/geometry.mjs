import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from './chromium.mjs'

await servePage(fileURLToPath(new URL('./geometry', import.meta.url)), async url => {
  const page = await openBrowser({ size: '390,800' })
  try {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false
    })
    await page.load(url, '!!window.check')
    if ((await page.evaluate('innerWidth')) !== 390) throw new Error('Expected a 390 px viewport')
    for (const gpu of [false, true]) {
      const errors = await page.evaluate(`check(${gpu})`)
      console.log(gpu ? 'GPU' : 'DOM', errors)
      if (errors.length) process.exitCode = 1
    }
  } finally {
    await page.close()
  }
})
