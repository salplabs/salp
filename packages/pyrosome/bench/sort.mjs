import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from '@salpland/pegea/bench'
const root = fileURLToPath(new URL('browser', import.meta.url))
await servePage(root, async url => {
  const browser = await openBrowser({ scale: 1 })
  try {
    await browser.load(url, '!!window.isolateSort')
    console.log(JSON.stringify(await browser.evaluate('isolateSort()')))
  } finally {
    await browser.close()
  }
})
