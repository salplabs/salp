import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, preview } from 'vite-plus'
import { median, openBrowser, pause } from '../../../packages/pegea/bench/chromium.mjs'
import { printProfile, traceWork } from '../../../packages/pegea/bench/trace.mjs'
import { measureAllocations, measureHeap } from './frames.mjs'
import { createProject } from './project.mjs'

/**
 * Measures the Visual Editor within the app, with a real language server and an entity of 800 KB, in
 * real milliseconds of the main thread per frame. A display at 120 Hz leaves 8.3. Usage:
 *
 *   node bench/visual.mjs [--dist=path] [--cpu=1,6] [--rounds=1] [--only=page,line] [--parts] [--picture=path]
 *     [--profile=undo]
 *
 * Unlike `ui.mjs` it leaves the other cores alone.
 */
const root = fileURLToPath(new URL('..', import.meta.url))
const option = name =>
  process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3)
const speeds = (option('cpu') ?? '1,6').split(',').map(Number)
const rounds = Number(option('rounds') ?? 1)
const only = option('only')?.split(',')
const showsParts = process.argv.includes('--parts')
const picture = option('picture')
/** Prints the functions that an action spends its time in. Needs a build with `--minify false`. */
const profiled = option('profile')

/** Adds the files to look at. Runs in the page. */
async function addEntities(name) {
  const storage = await navigator.storage.getDirectory()
  let folder = await storage.getDirectoryHandle('projects')
  for (const step of [name, 'BP', 'entities']) folder = await folder.getDirectoryHandle(step)
  const entity = (id, count) => {
    const groups = {}
    for (let index = 0; index < count; index++)
      groups[`bench:group_${index}`] = {
        'minecraft:health': { value: 10 + index, max: 20 + index },
        'minecraft:movement': { value: 0.25 },
        'minecraft:is_baby': {},
        'minecraft:scale': { value: 1.5 },
        'minecraft:behavior.melee_attack': {
          priority: 3,
          speed_multiplier: 1.25,
          track_target: true
        },
        'minecraft:behavior.random_stroll': { priority: 6, speed_multiplier: 0.8 },
        'minecraft:behavior.look_at_player': { priority: 7, look_distance: 6, probability: 0.02 },
        'minecraft:collision_box': { width: 0.6, height: 1.8 }
      }
    return {
      format_version: '1.21.0',
      'minecraft:entity': {
        description: { identifier: id, is_spawnable: true, is_summonable: true },
        component_groups: groups,
        components: { 'minecraft:health': { value: 10, max: 10 }, 'minecraft:physics': {} },
        // Nothing triggers them, which is a problem of each.
        events: Object.fromEntries(
          Array.from({ length: Math.min(count, 12) }, (_, at) => [
            `bench:event_${at}`,
            {
              add: { component_groups: Object.keys(groups).filter((_, index) => index % 12 === at) }
            }
          ])
        )
      }
    }
  }
  for (const [file, count] of [
    ['large_entity', 800],
    ['small_entity', 2]
  ]) {
    const handle = await folder.getFileHandle(`${file}.json`, { create: true })
    const writer = await handle.createWritable()
    await writer.write(JSON.stringify(entity(`bench:${file}`, count), null, 2))
    await writer.close()
  }
}

async function measure(browser, url, cpu) {
  const { send, evaluate, load } = browser
  await load(`${url}manifest.webmanifest`, 'document.readyState === "complete"')
  await evaluate(`(${createProject})('Bench', 60)`)
  await evaluate(`(${addEntities})('Bench')`)
  await load(url, 'document.body.innerText.includes("Bench")')
  const wait = async (expression, what) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const value = await evaluate(expression)
      if (value) return value
      await pause(50)
    }
    await show('failed')
    throw new Error(`Never saw ${what}.`)
  }
  const show = async name => {
    if (!picture) return
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(`${picture}-${name}.png`, Buffer.from(data, 'base64'))
  }
  const visible = (selector, text) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(element => element.getClientRects().length` +
    `${text ? ` && element.innerText?.trim().startsWith(${JSON.stringify(text)})` : ''})`
  const centers = (selector, text) =>
    `${visible(selector, text)}.map(element => { const box = element.getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2] })`
  const centerOf = (selector, text) => wait(`${centers(selector, text)}[0]`, text ?? selector)
  const mouse = (type, [x, y], rest = {}) =>
    send('Input.dispatchMouseEvent', { type, x, y, ...rest })
  const click = async (point, count = 1) => {
    await mouse('mouseMoved', point)
    for (let clickCount = 1; clickCount <= count; clickCount++)
      for (const type of ['mousePressed', 'mouseReleased'])
        await mouse(type, point, { button: 'left', clickCount })
  }
  const press = async (key, windowsVirtualKeyCode, more = {}) => {
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key
    const event = { key, code, windowsVirtualKeyCode, ...more }
    await send('Input.dispatchKeyEvent', { type: more.text ? 'keyDown' : 'rawKeyDown', ...event })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  const primary = (await evaluate('navigator.platform.startsWith("Mac")')) ? 4 : 2
  const choose = async (text, title = text) => {
    await press('p', 80, { modifiers: primary })
    await pause(400)
    await send('Input.insertText', { text })
    await wait(`${visible('[role=option]', title)}.length`, title)
    await pause(200)
    await press('Enter', 13)
  }
  const tabs = () => evaluate(centers('[data-tab-id]'))
  const nextFrames = 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))'
  const isOpen = `!!document.querySelector('[data-json-visual-editor] .form-row:not([style*="display: none"])')`

  await click(await centerOf('button', 'Continue'))
  await wait(`${visible('[role=treeitem]')}.length > 1`, 'the explorer')
  await wait('document.body.innerText.includes("LSP ready")', 'the language server')
  await pause(1000)
  const idle = await measureHeap(browser)
  const openVisual = async name => {
    await choose(name)
    await wait(`${visible('[data-tab-id]', name)}.length`, `the tab of ${name}`)
    await pause(500)
    await click(await centerOf('button', 'Open Visual Editor'))
    await wait(isOpen, 'the form')
    await pause(400)
    // Keeps the tab, where the next file would take its place.
    await click((await tabs()).at(-1), 2)
    await pause(300)
  }
  const results = {}
  const sizes = {}
  await openVisual('small_entity')
  await openVisual('large_entity')
  await pause(1500)
  await show('opened')
  const closeLast = async () => {
    await click((await tabs()).at(-1))
    await pause(150)
    const close = `${centers('[data-tab-id] button, [data-tab-id] [aria-label^="Close"]')}.at(-1)`
    await click(await wait(close, 'the close button'))
    await pause(250)
  }
  if (process.argv.includes('--leak')) {
    await closeLast()
    const cycle = async () => {
      const count = (await tabs()).length
      await click(await centerOf('button', 'Open Visual Editor'))
      await wait(isOpen, 'the form')
      await pause(250)
      if ((await tabs()).length !== count + 1) console.log('tabs', count, (await tabs()).length)
      await closeLast()
    }
    const nodes = async () => (await send('Memory.getDOMCounters')).nodes
    await click(await centerOf('[data-tab-id]', 'large_entity'))
    await pause(500)
    for (let index = 0; index < 4; index++) await cycle()
    for (let round = 0; round < 3; round++) {
      console.log('heap (MB)', (await measureHeap(browser)).toFixed(3), 'nodes', await nodes())
      for (let index = 0; index < 8; index++) await cycle()
    }
    console.log('heap (MB)', (await measureHeap(browser)).toFixed(3), 'nodes', await nodes())
    await show('leak')
    return { results: {}, sizes: {} }
  }
  const scroller = `document.querySelector('[data-json-visual-editor] .form')`
  const large = (await tabs()).length - 1
  await click(await wait(`${centers('.form-row .form-name')}[2]`, 'a row'))
  await pause(300)
  await send('Emulation.setCPUThrottlingRate', { rate: cpu })
  const run = async (name, count, step, gap = 0) => {
    if (only && !only.includes(name)) return
    const take = async times => {
      for (let index = 0; index < times; index++) {
        await step(index)
        await evaluate(nextFrames)
        if (gap) await pause(gap)
      }
    }
    await take(Math.min(6, count))
    if (name === profiled) {
      await printProfile(browser, () => take(count), count)
      return
    }
    const work = await traceWork(browser, () => take(count))
    results[name] = {
      ...work,
      work: (work.mean * work.count) / count,
      garbage:
        cpu === 1 && !gap
          ? (await measureAllocations(browser, () => take(Math.min(count, 10)))) /
            Math.min(count, 10)
          : 0
    }
  }
  const scroll = distance => evaluate(`void (${scroller}.scrollTop += ${distance})`)
  /** Opens or closes everything, with the menu of the largest group. */
  const pick = async label => {
    const name = `${visible('.form-row .form-name', 'Component groups')}[0]`
    await wait(`!!${name}`, 'the component groups')
    // As the form's own button for it does.
    await evaluate(`(() => {
      const name = ${name}
      const { x, y } = name.getBoundingClientRect()
      name.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: x + 40, clientY: y + 10 }))
    })()`)
    const item = await centerOf('[role=menuitem]', label)
    await pause(250)
    await click(item)
  }
  if (!only || only.includes('open and close the editor')) {
    await click(await centerOf('[data-tab-id]', 'large_entity'))
    await pause(400)
    await closeLast()
    await click(await centerOf('[data-tab-id]', 'large_entity'))
    await pause(400)
    await run('open and close the editor', 6, async index => {
      if (index % 2) return closeLast()
      await click(await centerOf('button', 'Open Visual Editor'))
      await wait(isOpen, 'the form')
      await pause(400)
    })
    await openVisual('large_entity')
    await pause(500)
  }
  const labels = ['Open everything inside', 'Close everything inside']
  await run('open or close all', 4, index => pick(labels[index % 2]), 250)
  await pick(labels[0])
  await pause(400)
  await run('line', 40, index => scroll(index % 40 < 20 ? 28 : -28))
  await run('page', 30, index => scroll(index % 20 < 10 ? 600 : -600))
  const point = await centerOf('.form')
  await run(
    'mouse wheel',
    20,
    index => mouse('mouseWheel', point, { deltaX: 0, deltaY: index % 20 < 10 ? 120 : -120 }),
    120
  )
  await run('arrow key', 30, index =>
    press(index % 20 < 10 ? 'ArrowDown' : 'ArrowUp', index % 20 < 10 ? 40 : 38)
  )
  await run('unused key', 20, () => press('F9', 120))
  const number = await evaluate(`${centers('.form-row.form-number .form-value')}[3]`)
  if (number) {
    await mouse('mouseMoved', number)
    await mouse('mousePressed', number, { button: 'left', clickCount: 1 })
    await run('drag a number', 40, index =>
      mouse('mouseMoved', [number[0] + 10 + (index % 30) * 2, number[1]], {
        button: 'left',
        buttons: 1
      })
    )
    await mouse('mouseReleased', number, { button: 'left', clickCount: 1 })
    await pause(600)
    await run('undo', 8, index => press('z', 90, { modifiers: primary + (index % 2 ? 8 : 0) }), 500)
  }
  await click(await centerOf('button[aria-label="Find a setting"]'))
  const search = await centerOf('input[aria-label="Find a setting"]')
  await click(search)
  const word = 'melee_at'
  await run(
    'search',
    16,
    index => {
      const letter = word[index % word.length]
      return index % word.length === 0
        ? evaluate(`(() => { const input = document.activeElement; input.select() })()`).then(() =>
            send('Input.insertText', { text: letter })
          )
        : send('Input.insertText', { text: letter })
    },
    30
  )
  await click(await centerOf('button[aria-label="Show replace"]'))
  await pause(300)
  for (const [name, field, word] of [
    ['find strings', 'search', 'bench:gr'],
    ['type a replacement', 'replace', 'somebody']
  ]) {
    await evaluate(`document.querySelector('[data-json-visual-editor] [name=${field}]').focus()`)
    await run(
      name,
      16,
      async index => {
        const letter = word[index % word.length]
        if (index % word.length === 0) await evaluate('document.activeElement.select()')
        await send('Input.insertText', { text: letter })
      },
      30
    )
  }
  await press('Escape', 27)
  await pause(500)
  const at = await tabs()
  await run('switch tab', 10, index => click(at[index % 2 ? large : large - 1]), 250)
  await show('end')
  await send('Emulation.setCPUThrottlingRate', { rate: 1 })
  if (cpu === 1 && !only) sizes['memory of both files (MB)'] = (await measureHeap(browser)) - idle
  return { results, sizes }
}

const given = option('dist')
const outDir = given ? resolve(given) : await mkdtemp(join(tmpdir(), 'salp-visual-bench-'))
if (!given)
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'error',
    build: { outDir, emptyOutDir: true }
  })
const server = await preview({
  root,
  configFile: false,
  logLevel: 'error',
  build: { outDir },
  preview: { host: '127.0.0.1', port: 0 }
})
try {
  for (const cpu of speeds) {
    const runs = []
    for (let round = 0; round < rounds; round++) {
      const browser = await openBrowser({ size: '1440,900', scale: 2 })
      try {
        runs.push(await measure(browser, server.resolvedUrls.local[0], cpu))
      } finally {
        await browser.close()
      }
    }
    console.log(`\nProcessor ${cpu}x slower, median of ${rounds} browsers, ms per frame`)
    console.log(''.padEnd(26), ' median     p95     max  all work  garbage (KB)')
    for (const name of Object.keys(runs[0].results)) {
      const of = key => median(runs.map(run => run.results[name][key]))
      const cells = ['median', 'p95', 'max', 'work', 'garbage'].map(key =>
        of(key)
          .toFixed(key === 'garbage' ? 0 : 2)
          .padStart(7)
      )
      const partsOf = key =>
        Object.keys(runs[0].results[name][key])
          .map(part => [part, median(runs.map(run => run.results[name][key][part]))])
          .filter(([, time]) => time >= 0.1)
          .map(([part, time]) => `${part} ${time.toFixed(1)}`)
          .join(' ')
      console.log(
        name.padEnd(26),
        ...cells,
        showsParts ? ` ${partsOf('parts')} | slowest: ${partsOf('worst')}` : ''
      )
    }
    for (const name of Object.keys(runs[0].sizes))
      console.log(name.padEnd(26), median(runs.map(run => run.sizes[name])).toFixed(2))
  }
} finally {
  await server.close()
  if (!given) await rm(outDir, { recursive: true, force: true })
}
process.exit()
