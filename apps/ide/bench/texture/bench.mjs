// Build outside the timing lock. Run the same output directory under the lock.
import { build, preview } from 'vite-plus'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { openBrowser, pause } from '@salplabs/pegea/bench'
const root = fileURLToPath(new URL('.', import.meta.url))
const outDir = resolve(process.argv[3])
const config = {
  root,
  mode: 'texture-bench',
  base: './',
  configFile: false,
  logLevel: 'error',
  resolve: {
    alias: {
      '~': resolve(root, '../../app'),
      // As in the IDE's own configuration.
      './codecModule': resolve(root, '../../../../packages/image-codec/src/streamModule.ts')
    }
  },
  worker: { format: 'es' },
  build: { outDir }
}
if (process.argv[2] === 'build') await build(config)
else {
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
  try {
    const browser = await openBrowser({ size: '420,860', scale: 3 })
    try {
      const url = server.resolvedUrls.local[0]
      const touch = process.argv[2] === 'touch'
      const sweep = touch || process.argv[2] === 'sweep'
      await browser.load(
        sweep ? url : url + '?bench',
        sweep ? "!!document.querySelector('button')?.onclick" : '!!window.measure'
      )
      const rate = Number(process.env.RATE ?? 1)
      await browser.send('Emulation.setCPUThrottlingRate', { rate })
      if (sweep) {
        let result
        if (touch) {
          await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true })
          const { x, y } = await browser.evaluate(
            "document.querySelector('canvas').getBoundingClientRect().toJSON()"
          )
          const start = performance.now()
          for (let index = 0; performance.now() - start < 5000; index++) {
            await browser.send('Input.dispatchTouchEvent', {
              type: index ? 'touchMove' : 'touchStart',
              touchPoints: [
                { x: x + 115 + 90 * Math.sin(index / 12), y: y + 115 + 90 * Math.cos(index / 17) }
              ]
            })
            await pause(12)
          }
          await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await pause(500)
          result = await browser.evaluate("document.querySelector('pre').textContent")
        } else
          result = await browser.evaluate(
            "document.querySelector('button').onclick().then(()=>document.querySelector('pre').textContent)"
          )
        if (
          !result.includes('callbacks') ||
          result.includes('· 0 edits') ||
          result.includes('· 0 PNGs')
        )
          throw Error(result)
        console.log(result)
      } else
        for (const extension of (process.env.FORMATS ?? 'png tga').split(' ')) {
          const noise = !!process.env.NOISE
          const tiled = !!process.env.TILED
          const cold = !!process.env.COLD
          if (!cold)
            for (const threaded of [false, true])
              await browser.evaluate(`measure(512,"${extension}",${threaded})`)
          for (let i = 0; i < Number(process.env.PAIRS ?? 5); i++)
            for (const threaded of [false, true]) {
              if (cold) {
                const query = '?bench&run=' + i + threaded + extension
                await browser.load(
                  server.resolvedUrls.local[0] + query,
                  `location.search==='${query}' && document.readyState==="complete" && !!window.measure`
                )
              }
              const size = Number(process.env.SIZE ?? 1024)
              const sample = await browser.evaluate(
                `measure(${size},"${extension}",${threaded},${noise},${tiled})`
              )
              console.log(
                JSON.stringify({ rate, size, extension, threaded, noise, tiled, cold, ...sample })
              )
            }
        }
    } finally {
      await browser.close()
    }
  } finally {
    await server.close()
  }
}
