import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build, preview } from 'vite-plus'
import { median, openBrowser, pause } from '../../../packages/pegea/bench/chromium.mjs'
import { createProject } from './project.mjs'

/**
 * Measures the whole app in a real browser: how long the main thread works for one click, key or
 * scroll step, with styles, layout and painting. What the app does on its own meanwhile counts too.
 * Fails when something got slower than `limits.json` allows. Needs `pnpm -C packages/salp-wasm build --release` once. Usage:
 *
 *   pnpm -C apps/ide bench:ui [--rounds=3] [--only="switch tab,type in the palette"] [--dist=path] [--files=2000]
 *
 * `--dist` measures an app that is already built, for example one from another commit.
 * `CHROME_PATH` picks a browser based on Chromium. The other cores stay busy meanwhile, as they are
 * while Minecraft runs, and because a processor that waits for clicks runs at half its speed.
 */
const root = fileURLToPath(new URL('..', import.meta.url))
const option = name =>
  process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3)
const rounds = Number(option('rounds') ?? 3)
const only = option('only')
  ?.split(',')
  .map(name => name.trim())
const fileCount = Number(option('files') ?? 2000)
/** How long the fixed work takes on the computer that the limits are for. */
const FIXED_WORK_MS = 4

async function measure({ send, evaluate, load, metric }, url) {
  await load(`${url}manifest.webmanifest`, 'document.readyState === "complete"')
  await evaluate(`(${createProject})('Bench', ${fileCount})`)
  await load(url, 'document.body.innerText.includes("Bench")')

  const wait = async (expression, what) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const value = await evaluate(expression)
      if (value) return value
      await pause(50)
    }
    throw new Error(`Never saw ${what}.`)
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
  const press = async (key, code, text) => {
    const event = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key }
    const windowsVirtualKeyCode = code
    await send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      text,
      ...event,
      windowsVirtualKeyCode
    })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event, windowsVirtualKeyCode })
  }
  const arrow = step => (step % 2 ? press('ArrowUp', 38) : press('ArrowDown', 40))
  const togglePalette = async open => {
    if (!open) return press('Escape', 27)
    const isMac = await evaluate('navigator.platform.startsWith("Mac")')
    const key = { key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: isMac ? 4 : 2 }
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  }

  await click(await centerOf('button', 'Continue'))
  await wait(`${visible('[role=treeitem]')}.length > 1`, 'the explorer')
  await pause(3000)

  /** Opens files the way people do, and keeps their tabs. */
  const tabCount = () => evaluate(`${visible('[data-tab-id]')}.length`)
  for (const name of ['thing_0100', 'thing_1502', 'thing_0104', 'thing_0108', 'thing_0102']) {
    const before = await tabCount()
    await togglePalette(true)
    await pause(500)
    await send('Input.insertText', { text: name })
    await wait(`${visible('[role=option]', name)}.length === 1`, name)
    await press('Enter', 13)
    await wait(`${visible('[data-tab-id]')}.length > ${before}`, `the tab of ${name}`)
    await pause(700)
    await click((await evaluate(centers('[data-tab-id]'))).at(-1), 2)
    await pause(400)
  }
  await pause(2000)
  const tabs = await evaluate(centers('[data-tab-id]'))
  const sidebarButton = await centerOf('[aria-label="Toggle Primary Sidebar"]')
  const panelButton = await centerOf('[aria-label="Toggle Bottom Panel"]')
  const views = [await centerOf('[aria-label="Search"]'), await centerOf('[aria-label="Explorer"]')]
  const menu = await centerOf('button, [role=menuitem]', 'File')
  const rows = await evaluate(centers('[role=treeitem]'))
  const row = rows[rows.length >> 1]
  const code = await centerOf('.salp-code')

  const fixedWork = () =>
    evaluate(`(() => {
      const start = performance.now()
      const values = new Float64Array(4096)
      for (let round = 0; round < 1200; round++)
        for (let index = 0; index < 4096; index++) values[index] += Math.sqrt(index + values[index])
      return performance.now() - start
    })()`)
  for (let warmUp = 0; warmUp < 20; warmUp++) await fixedWork()
  const work = []
  for (let sample = 0; sample < 20; sample++) work.push(await fixedWork())
  const slowdown = median(work) / FIXED_WORK_MS

  const results = {}
  const run = async (name, count, gap, step) => {
    if (only && !only.includes(name)) return
    for (let warmUp = 0; warmUp < 4; warmUp++) {
      await step(warmUp)
      await pause(gap)
    }
    await pause(1000)
    const before = await metric('TaskDuration')
    for (let index = 0; index < count; index++) {
      await step(index)
      await pause(gap)
    }
    await pause(500)
    const total = (await metric('TaskDuration')) - before
    results[name] = (total * 1000) / count / slowdown
  }
  await run('switch tab', 20, 350, index => click(tabs[index % 2]))
  await run('switch tab in one folder', 20, 350, index => click(tabs[2 + (index % 2)]))
  await click(tabs[0])
  await pause(800)
  await click(code)
  await run('type in the editor', 30, 110, () => press('x', 88, 'x'))
  await run('move the caret', 30, 110, arrow)
  await run('open or close the palette', 20, 450, index => togglePalette(index % 2 === 0))
  await togglePalette(true)
  await pause(600)
  await run('type in the palette', 20, 160, index =>
    index % 2 ? press('Backspace', 8) : press('t', 84, 't')
  )
  await run('arrow key in the palette', 20, 160, arrow)
  await togglePalette(false)
  await pause(600)
  await run('switch sidebar view', 16, 400, index => click(views[index % 2]))
  await run('toggle the sidebar', 12, 500, () => click(sidebarButton))
  await run('toggle the bottom panel', 12, 500, () => click(panelButton))
  await run('open or close a menu', 20, 350, index =>
    index % 2 ? press('Escape', 27) : click(menu)
  )
  await run('scroll the explorer', 90, 16, index =>
    mouse('mouseWheel', row, { deltaX: 0, deltaY: index % 60 < 30 ? 90 : -90 })
  )
  await run('point at an explorer row', 40, 60, index =>
    mouse('mouseMoved', rows[2 + (index % (rows.length - 6))])
  )
  await click(row)
  await pause(800)
  await run('arrow key in the explorer', 20, 150, arrow)
  return results
}

const given = option('dist')
const outDir = given ? resolve(given) : await mkdtemp(join(tmpdir(), 'salp-ui-bench-'))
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
const others = Array.from(
  { length: Math.max(1, availableParallelism() - 2) },
  () => new Worker('for (;;);', { eval: true })
)
const runs = []
try {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser({ size: '1440,900', scale: 1 })
    try {
      runs.push(await measure(browser, server.resolvedUrls.local[0]))
    } finally {
      await browser.close()
    }
  }
} finally {
  await Promise.all(others.map(other => other.terminate()))
  await server.close()
  if (!given) await rm(outDir, { recursive: true, force: true })
}

const limitsPath = new URL('limits.json', import.meta.url)
const limits = existsSync(limitsPath) ? JSON.parse(await readFile(limitsPath, 'utf8')) : {}
console.log(`${fileCount} files, median of ${rounds} browsers`.padEnd(40), 'measured     limit')
for (const name of Object.keys(runs[0])) {
  const value = median(runs.map(results => results[name]))
  const limit = limits[name]
  if (value > limit) process.exitCode = 1
  console.log(
    `${name.padEnd(38)}${value.toFixed(2).padStart(8)} ms` +
      `${limit === undefined ? '' : `${limit.toFixed(1).padStart(8)} ms`}${value > limit ? '  TOO MUCH' : ''}`
  )
}
process.exit()
