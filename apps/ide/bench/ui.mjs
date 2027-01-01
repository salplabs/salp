import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build, preview } from 'vite-plus'
import { median, openBrowser, pause } from '../../../packages/pegea/bench/chromium.mjs'
import { openWebKit } from '../../../packages/pegea/bench/webkit.mjs'
import { countCalls, measureAllocations, measureHeap, traceFrames, traceWork } from './frames.mjs'
import { round, report } from './report.mjs'
import { createProject } from './project.mjs'
import { studioEditors, studioFiles } from './studioFiles.mjs'
import { measureStudios, STUDIO_ACTIONS } from './studios.mjs'
import { webWasmPreview } from '../build/webWasm.ts'

/**
 * Measures the whole app in a real browser, for one click, key or scroll step:
 *
 * - `response`: main thread time from the input to the first frame that shows it
 * - `frame`: main thread time of the slowest frame after that, for example in an animation
 * - `work`: all main thread time, with styles, layout, painting and what the app does on its own
 * - `memory`: what scripts allocate
 *
 * for a studio also `first`, its slowest frame when its code loads as well, and `kept`, what stays in
 * memory each time it was open,
 *
 * and, for the whole app, what it downloads to start, what it keeps in memory and the main thread time per second while nobody uses it. Fails when something got slower than `limits.json` allows. Needs `pnpm -C packages/salp-wasm build --release` once. Usage:
 *
 *   pnpm -C apps/ide bench:ui [--rounds=3] [--only="switch tab,type in the palette"] [--dist=path] [--files=2000]
 *
 * `--dist` measures an app that is already built, for example one from another commit.
 *
 * While you work on something, compare two builds in well under a minute:
 *
 *   pnpm -C apps/ide exec vp build --outDir /tmp/before --emptyOutDir    (the same for /tmp/after)
 *   pnpm -C apps/ide bench:ui --quick --only="switch tab" --against=/tmp/before --dist=/tmp/after
 *
 * `--quick` repeats less, leaves the other cores alone, skips the numbers for the whole app and
 * checks no limits. It adds `calls`, the number of function calls, which is nearly the same in every run and
 * on every computer. `--against` measures a second build at the same time, so both meet the same load.
 * It checks no limits.
 *
 * `--browser=webkit` measures in the engine of the Mac app, with a WebKit that Playwright installed
 * (`WEBKIT_PATH` names another). It reports only times and checks no limits. `--real` reports the
 * milliseconds of this computer, as WebKit always does, instead of those of the one for the limits.
 *
 * `CHROME_PATH` picks a browser based on Chromium. The other cores stay busy meanwhile, as they are
 * while Minecraft runs, and because a processor that waits for clicks runs at half its speed.
 */
const root = fileURLToPath(new URL('..', import.meta.url))
const option = name =>
  process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3)
const quick = process.argv.includes('--quick')
const isWebKit = option('browser') === 'webkit'
/** WebKit rounds the clock of a page, so the fixed work can't be timed there. */
const isReal = isWebKit || process.argv.includes('--real')
const rounds = Number(option('rounds') ?? (quick ? 1 : 3))
if (!(rounds >= 1)) throw new Error('--rounds has to be 1 or more.')
const only = option('only')
  ?.split(',')
  .map(name => name.trim())
const fileCount = Number(option('files') ?? 2000)
/** How long the fixed work takes on the computer that the limits are for. */
const FIXED_WORK_MS = 4
/** Where `project.mjs` has the components of an entity, counted from 1. */
const COMPONENTS_LINE = 9

const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length

/** What `index.html` asks for before anything runs, compressed, in KiB. */
async function startupSize(folder) {
  const page = await readFile(join(folder, 'index.html'), 'utf8')
  const files = new Set(
    [...page.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
  )
  let bytes = 0
  for (const file of files) bytes += gzipSync(await readFile(join(folder, file))).length
  return bytes / 1024
}

/** `progress.step` tells what was measured last, in case the browser stops answering. */
async function measure(browser, url, progress) {
  const { evaluate, load, mouse } = browser
  await load(`${url}manifest.webmanifest`, 'document.readyState === "complete"')
  const files = studioFiles().map(([path, content]) =>
    Buffer.isBuffer(content) ? [path, content.toString('base64'), true] : [path, content]
  )
  await evaluate(`(${createProject})('Bench', ${fileCount}, ${JSON.stringify(files)})`)
  // Studios open as in a new installation, everything else as text. WebKit takes one expression only.
  await evaluate(
    `localStorage.setItem('salp-ide-editor-workflow', 'custom'),
     localStorage.setItem('salp-ide-editor-defaults', '${JSON.stringify(studioEditors)}')`
  )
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
  const click = async (point, count = 1, button = 'left') => {
    await mouse('move', point)
    for (let clickCount = 1; clickCount <= count; clickCount++)
      for (const type of ['down', 'up']) await mouse(type, point, { button, clickCount })
  }
  const press = (key, keyCode, text) =>
    browser.press({
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      keyCode,
      text
    })
  const arrow = step => (step % 2 ? press('ArrowUp', 38) : press('ArrowDown', 40))
  const isMac = await evaluate('navigator.platform.startsWith("Mac")')
  const shortcut = (key, code, keyCode, alt = false) =>
    browser.press({
      key,
      code,
      keyCode,
      modifiers: [isMac ? 'meta' : 'ctrl', ...(alt ? ['alt'] : [])]
    })
  const escape = () => press('Escape', 27)
  const togglePalette = open => (open ? shortcut('p', 'KeyP', 80) : escape())

  await click(await centerOf('button', 'Continue'))
  await wait(`${visible('[role=treeitem]')}.length > 1`, 'the explorer')
  /** Main thread milliseconds of `step`. Chromium counts them without a trace, which costs some. */
  const workOf = async step => {
    if (isWebKit) return traceWork(browser, step)
    const before = await browser.metric('TaskDuration')
    await step()
    return ((await browser.metric('TaskDuration')) - before) * 1000
  }
  const secondOfWork = () => workOf(() => pause(1000))
  // The language server reads the project first, which would count for whatever is measured.
  let heap, idle
  if (quick) for (let second = 0; second < 12 && (await secondOfWork()) > 5; second++);
  else {
    await pause(12_000)
    if (!isWebKit) heap = await measureHeap(browser)
    // The browser cleans up once on its own, some seconds later. What the app repeats is in most seconds.
    const seconds = []
    for (let second = 0; second < 15; second++) seconds.push(await secondOfWork())
    idle = median(seconds)
  }

  /** Opens files the way people do, and keeps their tabs. */
  const tabCount = () => evaluate(`${visible('[data-tab-id]')}.length`)
  const openFile = async name => {
    const before = await tabCount()
    await togglePalette(true)
    await pause(500)
    await browser.insertText(name)
    await wait(`${visible('[role=option]', name)}.length === 1`, name)
    await press('Enter', 13)
    await wait(`${visible('[data-tab-id]')}.length > ${before}`, `the tab of ${name}`)
    await pause(700)
    await click((await evaluate(centers('[data-tab-id]'))).at(-1), 2)
    await pause(400)
  }
  const fixedWork = () =>
    evaluate(`(() => {
      const start = performance.now()
      const values = new Float64Array(4096)
      for (let round = 0; round < 1200; round++)
        for (let index = 0; index < 4096; index++) values[index] += Math.sqrt(index + values[index])
      return performance.now() - start
    })()`)
  const measureSlowdown = async () => {
    for (let warmUp = 0; warmUp < 20; warmUp++) await fixedWork()
    const times = []
    for (let sample = 0; sample < 20; sample++) times.push(await fixedWork())
    return median(times) / FIXED_WORK_MS
  }
  const slowdown = isReal ? 1 : await measureSlowdown()

  const results = {}
  const isWanted = name => !only || only.includes(name)
  /**
   * `reset` undoes the step beforehand, unmeasured. With `once`, the very first time counts as well,
   * when code loads. With `keeps`, so does what stays in memory after each time.
   */
  const run = async (name, count, gap, step, reset, { once = false, keeps = false } = {}) => {
    if (!isWanted(name)) return
    progress.step = name
    const repeat = async (times, measured, wait = gap) => {
      const values = []
      for (let index = 0; index < times; index++) {
        if (reset) {
          await reset()
          await pause(gap)
        }
        values.push(
          await measured(async () => {
            await step(index)
            await pause(wait)
          })
        )
      }
      return values
    }
    const first = once ? (await repeat(1, take => traceFrames(browser, take), 1000))[0] : undefined
    await repeat(Math.min(count, 4), take => take())
    await pause(1000)
    // An even number of times, so that a step that toggles something ends as it began.
    const few = Math.min(count, quick ? 4 : 10)
    const work = isWebKit ? undefined : await repeat(quick ? Math.min(count, 10) : count, workOf)
    // The trace has to last until the frame shows.
    const frames = (
      await repeat(
        isWebKit ? Math.min(count, 10) : few,
        take => traceFrames(browser, take),
        Math.max(gap, 60)
      )
    ).filter(Boolean)
    results[name] = {
      response: median(frames.map(frame => frame.first)) / slowdown,
      frame: median(frames.map(frame => frame.slowest)) / slowdown,
      work: mean(work ?? frames.map(frame => frame.work)) / slowdown,
      first: first && first.slowest / slowdown
    }
    if (isWebKit) {
      results[name].wait = median(frames.map(frame => frame.wait))
      return
    }
    results[name].memory = mean(await repeat(few, take => measureAllocations(browser, take)))
    if (keeps) {
      const before = await measureHeap(browser)
      await repeat(5, take => take())
      results[name].kept = (((await measureHeap(browser)) - before) * 1024) / 5
    }
    if (quick) results[name].calls = median(await repeat(4, take => countCalls(browser, take)))
  }
  // Browsers keep the shortcut without Alt for their own tabs.
  const closeTab = () => shortcut('w', 'KeyW', 87, true)
  const studios = () =>
    measureStudios({
      ...{ evaluate, insertText: browser.insertText, wheel: browser.wheel, mouse, click },
      ...{ run, isWanted, wait, visible, centers, centerOf },
      ...{ openFile, tabCount, closeTab }
    })
  if (only?.every(name => STUDIO_ACTIONS.includes(name))) {
    await studios()
    return { heap, idle, results }
  }
  for (const name of ['thing_0100', 'thing_1502', 'thing_0104', 'thing_0108', 'thing_0102'])
    await openFile(name)
  await pause(2000)
  if (!(await evaluate('!!document.querySelector(".salp-code-drawn")')))
    throw new Error('The editor draws without WebGPU here, unlike in the app.')
  const tabs = await evaluate(centers('[data-tab-id]'))
  const sidebarButton = await centerOf('[aria-label="Toggle Primary Sidebar"]')
  const panelButton = await centerOf('[aria-label="Toggle Bottom Panel"]')
  const views = [await centerOf('[aria-label="Search"]'), await centerOf('[aria-label="Explorer"]')]
  const menu = await centerOf('button, [role=menuitem]', 'File')
  // Only rows that the pointer can reach: a tree keeps some more, which lie behind other sections.
  const rows = await evaluate(
    `${centers('[role=treeitem]')}
      .filter(([x, y]) => document.elementFromPoint(x, y)?.closest('[role=treeitem]'))
      .sort((left, right) => left[1] - right[1])`
  )
  const row = rows[rows.length >> 1]
  const code = await centerOf('.salp-code')

  await run('switch tab', 20, 350, index => click(tabs[index % 2]))
  await run('switch tab in one folder', 20, 350, index => click(tabs[2 + (index % 2)]))
  await click(tabs[0])
  await pause(800)
  await click(code)
  await run('type in the editor', 30, 110, () => press('x', 88, 'x'))
  await run('move the caret', 30, 110, arrow)
  if (!only || only.includes('suggest in the editor')) {
    // Into the components of an entity, where the language server has a few hundred suggestions.
    await click(tabs[1])
    await pause(800)
    await click(code)
    await shortcut(isMac ? 'ArrowUp' : 'Home', isMac ? 'ArrowUp' : 'Home', isMac ? 38 : 36)
    for (let line = 1; line < COMPONENTS_LINE; line++) await press('ArrowDown', 40)
    await press('End', 35)
    await press('Enter', 13, '\r')
    await run(
      'suggest in the editor',
      10,
      300,
      async () => {
        await press('"', 222, '"')
        await wait(`${visible('.salp-completion')}.length`, 'the suggestions')
      },
      async () => {
        await escape()
        await press('Backspace', 8)
      }
    )
    await escape()
    await shortcut('z', 'KeyZ', 90)
    await click(tabs[0])
    await pause(800)
    await click(code)
  }
  await run(
    'open the palette',
    10,
    450,
    () => togglePalette(true),
    () => togglePalette(false)
  )
  await run(
    'close the palette',
    10,
    450,
    () => togglePalette(false),
    () => togglePalette(true)
  )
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
  await run('open a menu', 10, 350, () => click(menu), escape)
  // An open menu would take the next click and the keys after it.
  await escape()
  await wait(`!${visible('[role=menu]')}.length`, 'the menu close')
  await run('open the menu of a file', 10, 350, () => click(row, 1, 'right'), escape)
  await escape()
  await run('open the menu of a tab', 10, 450, () => click(tabs[0], 1, 'right'), escape)
  await escape()
  await pause(500)
  await run('open the settings', 10, 700, () => shortcut(',', 'Comma', 188), escape)
  await escape()
  await pause(700)
  const split = await centerOf('[aria-label="Split editor right"]')
  const groups = visible('[data-salp-editor-group]')
  // A split takes its tab along, so the tab is closed there and opened here again.
  const join = async () => {
    if ((await evaluate(`${groups}.length`)) === 1) return
    await closeTab()
    await wait(`${groups}.length === 1`, 'one editor group')
    await openFile('thing_0102')
  }
  await click(tabs.at(-1))
  await pause(500)
  await run('split the editor', 4, 700, () => click(split), join)
  if (isWanted('split the editor')) await join()
  await run('scroll the explorer', 90, 16, index => browser.wheel(row, index % 60 < 30 ? 90 : -90))
  await run('point at an explorer row', 40, 60, index =>
    mouse('move', rows[2 + (index % (rows.length - 6))])
  )
  if (isWanted('arrow key in the explorer')) {
    await click(row)
    await wait('document.activeElement?.role === "treeitem"', 'the focused row')
    await pause(800)
    await run('arrow key in the explorer', 20, 150, arrow)
  }
  if (isWanted('open or close a folder')) {
    await browser.wheel(row, -100_000)
    await pause(500)
    const folder = await centerOf('[role=treeitem][aria-level="2"][aria-expanded=true]')
    await run('open or close a folder', 12, 400, () => click(folder))
  }
  await studios()
  return { heap, idle, results }
}

async function buildApp() {
  const outDir = await mkdtemp(join(tmpdir(), 'salp-ui-bench-'))
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'error',
    build: { outDir, emptyOutDir: true }
  })
  return outDir
}

const serve = outDir =>
  preview({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [webWasmPreview()],
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 }
  })

async function measureOnce(server) {
  const open = isWebKit ? openWebKit : openBrowser
  const progress = { step: 'the start' }
  let browser
  try {
    browser = await open({ size: '1440,900', scale: 1 })
    return await measure(browser, server.resolvedUrls.local[0], progress)
  } catch (error) {
    throw new Error(`after ${progress.step}: ${error.message}`, { cause: error })
  } finally {
    await browser?.close()
  }
}

const given = option('dist')
const against = option('against')
const outDir = given ? resolve(given) : await buildApp()
const folders = against ? [resolve(against), outDir] : [outDir]
const servers = await Promise.all(folders.map(serve))
const others = Array.from(
  { length: quick ? 0 : Math.max(1, availableParallelism() - 2) },
  () => new Worker('for (;;);', { eval: true })
)
const downloads = await Promise.all(folders.map(startupSize))
/** For each build, what every round measured. */
const measured = folders.map(() => [])
try {
  for (let round = 1; round <= rounds; round++) {
    const results = await Promise.allSettled(servers.map(measureOnce))
    const failed = results.find(result => result.status === 'rejected')
    if (!failed) results.forEach(({ value }, index) => measured[index].push(value))
    else {
      // The other rounds took minutes and still count.
      console.error(`Round ${round} of ${rounds} failed ${failed.reason.message}`)
      process.exitCode = 1
    }
  }
} finally {
  await Promise.all(others.map(other => other.terminate()))
  await Promise.all(servers.map(server => server.close()))
  if (!given) await rm(outDir, { recursive: true, force: true })
}

const UNITS = {
  response: 'ms',
  frame: 'ms',
  first: 'ms',
  work: 'ms',
  wait: 'ms',
  memory: 'KiB',
  kept: 'KiB',
  calls: ''
}
if (!measured[0].length) process.exit()
const finished = measured[0].length
const names = Object.keys(measured[0][0].results)
const middle = (runs, read) => median(runs.map(read))

/** Two builds side by side, "before → after". */
function compare() {
  console.log(
    `${fileCount} files, median of ${finished} browsers, "before → after", both builds at once, no limits checked`
  )
  const cell = (label, read, unit) => {
    const [before, after] = measured.map(runs => middle(runs, read))
    if (before === undefined || after === undefined) return ''
    return `${label} ${round(before)} → ${round(after)} ${unit}`.padEnd(30)
  }
  for (const name of names)
    console.log(
      name.padEnd(28),
      ...Object.entries(UNITS).map(([kind, unit]) =>
        cell(kind, run => run.results[name][kind], unit)
      )
    )
  console.log(`download to start ${downloads.map(round).join(' → ')} KiB`)
}

async function checkLimits() {
  const limitsPath = new URL('limits.json', import.meta.url)
  const limits =
    !quick && !isWebKit && existsSync(limitsPath)
      ? JSON.parse(await readFile(limitsPath, 'utf8'))
      : {}
  const [runs] = measured
  const mode = quick || isWebKit ? 'no limits checked' : '"measured of limit"'
  console.log(`${fileCount} files, median of ${finished} browsers, ${mode}`)
  for (const name of names) {
    const cells = Object.entries(UNITS).map(([kind, unit]) =>
      report(
        kind,
        middle(runs, run => run.results[name][kind]),
        limits[name]?.[kind],
        unit
      )
    )
    console.log(name.padEnd(28), ...cells.map(cell => cell.padEnd(29)))
  }
  console.log(report('download to start', downloads[0], limits.download, 'KiB'))
  if (quick) return
  console.log(
    report(
      'memory with a project',
      middle(runs, run => run.heap),
      limits.heap,
      'MiB'
    )
  )
  console.log(
    report(
      'idle',
      middle(runs, run => run.idle),
      limits.idle,
      'ms per second'
    )
  )
}

if (against) compare()
else await checkLimits()
process.exit()
