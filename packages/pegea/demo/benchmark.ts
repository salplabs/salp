import { singleSelection, type EditorModel, type EditorView } from '../src/index'

const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))

const percentile = (values: readonly number[], part: number) =>
  values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * part))]!

export interface Measurement {
  readonly name: string
  /** Script time per frame, including layout. */
  readonly work: { readonly mean: number; readonly p99: number }
  readonly frames: number
  /** Frames that took longer than one and a half screen refreshes. */
  readonly late: number
}

async function measure(
  name: string,
  frames: number,
  refresh: number,
  work: (frame: number) => void
): Promise<Measurement> {
  const durations: number[] = []
  let late = 0
  let previous = await nextFrame()
  for (let frame = 0; frame < frames; frame++) {
    const start = performance.now()
    work(frame)
    durations.push(performance.now() - start)
    const now = await nextFrame()
    if (now - previous > refresh * 1.5) late++
    previous = now
  }
  const mean = durations.reduce((sum, value) => sum + value, 0) / frames
  return { name, work: { mean, p99: percentile(durations, 0.99) }, frames, late }
}

/** Types and scrolls through the editor's own event handlers. */
export async function runBenchmark(view: EditorView, model: EditorModel) {
  const intervals: number[] = []
  let previous = await nextFrame()
  for (let index = 0; index < 60; index++) {
    const now = await nextFrame()
    intervals.push(now - previous)
    previous = now
  }
  const refresh = percentile(intervals, 0.5)
  const seconds = (count: number) => Math.round((count * 1000) / refresh)

  const send = (inputType: string, data?: string) =>
    view.content.dispatchEvent(
      new InputEvent('beforeinput', { inputType, data, cancelable: true, bubbles: true })
    )
  /** Layout belongs to the cost of a change, so it is forced here. */
  const settle = () => {
    view.flush()
    void view.content.offsetHeight
  }
  const goTo = async (part: number) => {
    const { text } = model
    const line = text.line(Math.floor((text.lines - 1) * part))
    const position = line.from + Math.floor((line.to - line.from) * part)
    view.focus()
    model.select(singleSelection(position))
    view.reveal()
    for (let index = 0; index < 5; index++) await nextFrame()
  }

  const results: Measurement[] = []
  await goTo(0.5)
  results.push(
    await measure('Type', seconds(3), refresh, () => {
      send('insertText', 'x')
      settle()
    })
  )
  results.push(
    await measure('New line', seconds(1), refresh, () => {
      send('insertParagraph')
      settle()
    })
  )
  results.push(
    await measure('Undo', seconds(0.5), refresh, () => {
      send('historyUndo')
      settle()
    })
  )
  const scroll = (name: string, speed: number) =>
    measure(name, seconds(3), refresh, () => {
      view.dom.scrollTop += Math.round((speed * refresh) / 1000)
      // Scroll events would arrive with the next frame; this includes them in the measured work.
      view.dom.dispatchEvent(new Event('scroll'))
      void view.content.offsetHeight
    })
  await goTo(0.25)
  results.push(await scroll('Scroll', 3000))
  results.push(await scroll('Fast scroll', 60_000))
  return { refreshRate: 1000 / refresh, results }
}
