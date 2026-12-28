import { EditorDocument, EditorModel, EditorView, singleSelection } from '../../src/index'
import { json } from '../../src/language/json'
import { connectGpu, drawWithGpu } from '../../src/gpu'

/** The page that `bench/browser.mjs` drives. */
let view: EditorView
let model: EditorModel
let text = ''

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

/** Always the same work. How long it takes says how fast the computer runs right now. */
const numbers = new Int32Array(4096)
function work(): void {
  let hash = 1
  for (let index = 0; index < 150_000; index++) {
    hash = Math.imul(hash ^ index, 16_777_619)
    numbers[(hash >>> 8) & 4095]! += hash
  }
}

const actions = {
  work,
  scroll: () => void (view.dom.scrollTop += view.lineHeight),
  // Turns back before it reaches an end of the text, where there would be nothing to draw.
  jump: (frame: number) => void (view.dom.scrollTop += (frame % 30 < 15 ? 3 : -3) * view.height)
}

const bench = {
  isReady: true,
  nextFrame,
  length: () => model.text.length,
  generate(size: number): void {
    const lines = ['{']
    for (let index = 0, length = 0; length < size; index++) {
      const line = `  "minecraft:thing_${index}": { "value": ${index}, "name": "entry ${index}", "on": true },`
      lines.push(line)
      length += line.length + 1
    }
    text = `${lines.join('\n')}\n  "end": true\n}\n`
  },
  /** Milliseconds from having the text to having drawn it, and what they were spent on. */
  async open(usesGpu: boolean): Promise<Record<string, number>> {
    const start = performance.now()
    model = new EditorModel(new EditorDocument(text, json))
    const loaded = performance.now()
    if (usesGpu && !(await connectGpu())) throw new Error('This browser has no WebGPU')
    const connected = performance.now()
    view = new EditorView(document.getElementById('editor')!, model)
    if (usesGpu) drawWithGpu(view)
    view.flush()
    void view.content.offsetHeight
    const drawn = performance.now()
    return {
      document: loaded - start,
      gpu: connected - loaded,
      view: drawn - connected,
      total: drawn - start
    }
  },
  close(): void {
    view.dispose()
    model.dispose()
    view = model = undefined!
  },
  forgetText: () => void (text = ''),
  async goToMiddle(): Promise<void> {
    const line = model.text.lines >> 1
    model.select(singleSelection(model.text.lineEnd(line)))
    view.focus()
    view.reveal()
    for (let frame = 0; frame < 10; frame++) await nextFrame()
  },
  /** Does something once per frame. */
  async run(action: keyof typeof actions, frames: number): Promise<void> {
    for (let frame = 0; frame < frames; frame++) {
      await nextFrame()
      actions[action](frame)
    }
    await nextFrame()
  },
  /**
   * Milliseconds of the main thread for the frame that takes longer than 98 % of the others. Work
   * that only some frames do hides in an average, but is what makes scrolling stutter.
   */
  async slowest(action: keyof typeof actions, frames: number): Promise<number> {
    const times: number[] = []
    const { port1, port2 } = new MessageChannel()
    let start = 0
    // The browser gets to a message once it has painted.
    port1.onmessage = () => times.push(performance.now() - start)
    for (let frame = 0; frame < frames; frame++) {
      await nextFrame()
      start = performance.now()
      port2.postMessage(0)
      actions[action](frame)
    }
    await nextFrame()
    port1.close()
    return times.sort((a, b) => a - b)[Math.floor(frames * 0.98)]!
  }
}
declare global {
  interface Window {
    bench: typeof bench
  }
}
window.bench = bench
// An application does this while it starts, too.
void connectGpu()
