import { fileURLToPath } from 'node:url'
import { median, openBrowser, servePage } from '@salpland/pegea/bench'
const root = fileURLToPath(new URL('browser', import.meta.url))
const rounds = Number(process.argv.find(arg => arg.startsWith('--rounds='))?.slice(9) ?? 5)
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('Expected positive --rounds')
const runs = []
await servePage(root, async url => {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser(url)
    try {
      await browser.load()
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
