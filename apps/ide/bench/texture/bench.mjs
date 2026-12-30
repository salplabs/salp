// Build outside the timing lock. Run the same output directory under the lock.
import { build, preview } from 'vite-plus'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { openBrowser } from '@salpland/pegea/bench'
const root = fileURLToPath(new URL('.', import.meta.url))
const outDir = resolve(process.argv[3])
const config = {
  root,
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '~': resolve(root, '../../app') } },
  worker: { format: 'es' },
  build: { outDir }
}
if (process.argv[2] === 'build') await build(config)
else {
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
  try {
    const browser = await openBrowser({ size: '420,860', scale: 3 })
    try {
      await browser.load(server.resolvedUrls.local[0], 'document.readyState==="complete"')
      const rate = Number(process.env.RATE ?? 1)
      await browser.send('Emulation.setCPUThrottlingRate', { rate })
      for (const extension of ['png', 'tga']) {
        for (const threaded of [false, true])
          await browser.evaluate(`measure(256,"${extension}",${threaded})`)
        for (let i = 0; i < Number(process.env.PAIRS ?? 5); i++)
          for (const threaded of [false, true]) {
            const size = Number(process.env.SIZE ?? 1024)
            const sample = await browser.evaluate(`measure(${size},"${extension}",${threaded})`)
            console.log(JSON.stringify({ rate, size, extension, threaded, ...sample }))
          }
      }
    } finally {
      await browser.close()
    }
  } finally {
    await server.close()
  }
}
