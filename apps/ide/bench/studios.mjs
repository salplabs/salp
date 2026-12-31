import { pause } from '../../../packages/pegea/bench/chromium.mjs'

/** Each studio, the file it opens and how long that takes to come to rest. */
const STUDIOS = [
  ['texture', 'studio_texture'],
  ['structure', 'studio_structure'],
  ['model', 'studio_model.geo'],
  ['particle', 'studio_particle'],
  ['dialogue', 'studio_dialogue'],
  ['form', 'studio_form']
]
const OPENING_MS = 500
/** When a drag rests, the studio traces the effect again. Every step waits until that is over. */
const TRACED_MS = 400
const SWITCH = 'switch between two studios'
/** The first turn of the wheel draws the first frame since the studio was parked. */
const BACK = 'go back to a structure and zoom'
const DRAG = 'drag a number in a studio'
export const STUDIO_ACTIONS = [
  ...STUDIOS.flatMap(([studio]) => [`open a ${studio} studio`, `close a ${studio} studio`]),
  SWITCH,
  BACK,
  DRAG
]

/** Opens, switches, edits and closes the visual editors. Comes last, as it leaves an unsaved file. */
export async function measureStudios(page) {
  const {
    run,
    isWanted,
    wait,
    visible,
    evaluate,
    centers,
    centerOf,
    click,
    mouse,
    wheel,
    openFile,
    closeTab
  } = page
  if (!STUDIO_ACTIONS.some(isWanted)) return
  const tabs = visible('[data-tab-id]')
  const closeAll = async (but = 0) => {
    for (;;) {
      const count = await page.tabCount()
      if (count <= but) return
      await closeTab()
      const closed = `${tabs}.length < ${count}`
      const discard = centers('[role=dialog] button', "Don't save")
      const result = await wait(`${closed} || ${discard}[0]`, 'the tab close or save prompt')
      if (result !== true) {
        await click(result)
        await wait(`${closed} && !${discard}.length`, 'the tab close')
      }
    }
  }
  await closeAll()
  await openFile('thing_0100')
  // Shows the files of all studios without opening one, which would load its code.
  await click(await centerOf('input[placeholder="Filter files"]'))
  await page.insertText('studio_')
  const row = name => centerOf('[role=treeitem]', name)
  /** Opens a studio and keeps its tab, where the next file would take its place. */
  const keepOpen = async name => {
    const before = await page.tabCount()
    await click(await row(name), 2)
    await wait(`${tabs}.length > ${before}`, `the tab of ${name}`)
    await pause(1000)
  }

  for (const [studio, name] of STUDIOS) {
    const open = `open a ${studio} studio`
    const close = `close a ${studio} studio`
    if (!isWanted(open) && !isWanted(close)) continue
    const openIt = async () => {
      await click(await row(name))
      await wait(`${tabs}.length === 2`, `the tab of ${name}`)
    }
    await run(open, 3, OPENING_MS, openIt, () => closeAll(1), { once: true })
    const openAgain = async () => {
      await closeAll(1)
      await openIt()
    }
    await run(close, 3, OPENING_MS, closeTab, openAgain, { keeps: true })
    await closeAll(1)
  }

  if (isWanted(SWITCH)) {
    await keepOpen('studio_texture')
    await keepOpen('studio_particle')
    const points = await evaluate(centers('[data-tab-id]'))
    await run(SWITCH, 6, OPENING_MS, index => click(points[1 + (index % 2)]))
    await closeAll(1)
  }

  if (isWanted(BACK)) {
    await keepOpen('studio_structure')
    const [text, structure] = await evaluate(centers('[data-tab-id]'))
    const view = await centerOf('canvas')
    const goBack = async () => {
      await click(structure)
      await pause(200)
      await wheel(view, 40)
    }
    await run(BACK, 6, OPENING_MS, goBack, () => click(text))
    await closeAll(1)
  }

  if (isWanted(DRAG)) {
    await keepOpen('studio_particle')
    // Playing would redraw the page on its own.
    await click(await centerOf('[aria-label="Pause particles"]'))
    const [x, y] = await centerOf(
      '[data-slot=number-scrub-field] .cursor-ew-resize, .salp-number-scrub-handle'
    )
    await mouse('down', [x, y], { button: 'left', clickCount: 1 })
    await run(DRAG, 30, TRACED_MS, index =>
      mouse('move', [x + 10 + (index % 20) * 2, y], { button: 'left', buttons: 1 })
    )
    await mouse('up', [x, y], { button: 'left', clickCount: 1 })
  }
}
