import { fileURLToPath } from 'node:url'
import { loadavg } from 'node:os'
import { openBrowser, servePage, median } from './chromium.mjs'

const gpu = !process.argv.includes('--dom')
const kind = process.argv.includes('--molang') ? 'molang' : 'json'
const rounds = Number(process.argv.find(arg => arg.startsWith('--rounds='))?.slice(9) ?? 5)
const frames = 30
const results = [[], []]
const key = { key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88 }
async function run(page, url, compiled) {
  const { load, evaluate, metric, send } = page
  await load(url)
  await evaluate('bench.warmUp()')
  const heap = async () => {
    await send('HeapProfiler.collectGarbage')
    return metric('JSHeapUsedSize')
  }
  const before = await heap()
  const sample = {}
  const work = async (name, count, fn) => {
    await evaluate('bench.takeProbes()')
    const start = await metric('TaskDuration')
    await fn()
    const elapsed = ((await metric('TaskDuration')) - start) * 1000
    const probes = await evaluate('bench.takeProbes()')
    const raw = (elapsed - probes.time) / count
    sample[name] = raw
    sample[name + 'Scaled'] = (raw * 0.142 * probes.count) / probes.time
  }
  await evaluate(`bench.generate(1048576,'${kind}',${compiled})`)
  const open = () => evaluate(`bench.open(${gpu}).then(bench.nextFrame).then(bench.nextFrame)`)
  await work('cold', 1, open)
  await evaluate('bench.close()')
  await work('second', 1, open)
  await evaluate('bench.forgetText()')
  // The limit is that of `browser.mjs`, which also measures before anything scrolls.
  sample.heap = (await heap()) - before
  await evaluate('bench.goToMiddle()')
  const type = async count => {
    const length = await evaluate('bench.length()')
    for (let i = 0; i < count; i++) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: 'x', ...key })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
      await evaluate('bench.probeFrame()')
    }
    if ((await evaluate('bench.length()')) !== length + count) throw new Error('Dropped input')
  }
  await type(15)
  await work('type', frames, () => type(frames))
  await evaluate("bench.run('scroll',15)")
  await work('scroll', frames, () => evaluate(`bench.run('scroll',${frames})`))
  await work('jump', frames, () => evaluate(`bench.run('jump',${frames})`))
  await evaluate(`bench.close();bench.generate(1048576,'${kind}',${compiled})`)
  await work('open', 1, open)
  await evaluate('bench.close();bench.forgetText()')
  sample.closed = (await heap()) - before
  if (compiled) {
    sample.distantEdit = await evaluate('bench.distantEdit()')
    if (sample.distantEdit.p95 > 1) process.exitCode = 1
  }
  results[Number(compiled)].push(sample)
  console.log(JSON.stringify({ kind, gpu, compiled, load: loadavg()[0], ...sample }))
}
await servePage(fileURLToPath(new URL('browser', import.meta.url)), async url => {
  for (let i = 0; i < rounds; i++)
    for (const compiled of i % 2 ? [true, false] : [false, true]) {
      const page = await openBrowser()
      try {
        await run(page, url, compiled)
      } finally {
        await page.close()
      }
    }
})
for (const [name, limit] of Object.entries({
  openScaled: gpu ? 2.1 : 3.4,
  typeScaled: gpu ? 0.8 : 1.2,
  scrollScaled: gpu ? 0.6 : 0.5,
  heap: 1.7e6,
  closed: 1.4e6
})) {
  const [hand, compiled] = results.map(group => median(group.map(run => run[name])))
  console.log(name, hand, compiled, limit)
  if (compiled > limit) process.exitCode = 1
}
