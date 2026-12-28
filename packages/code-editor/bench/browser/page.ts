import { EditorDocument, EditorModel, EditorView, json, singleSelection } from '../../src/index'
import { connectGpu, GpuSurface } from '../../src/gpu'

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
  type(): void {
    const event = { inputType: 'insertText', data: 'x', cancelable: true, bubbles: true }
    view.content.dispatchEvent(new InputEvent('beforeinput', event))
  },
  scroll: () => void (view.dom.scrollTop += view.lineHeight),
  jump: (frame: number) => void (view.dom.scrollTop += (frame % 200 < 100 ? 3 : -3) * view.height)
}

const bench = {
  isReady: true,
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
    const surface = usesGpu ? await GpuSurface.create() : null
    if (usesGpu && !surface) throw new Error('This browser has no WebGPU')
    const created = performance.now()
    view = new EditorView(document.getElementById('editor')!, model, {
      surface: surface ?? undefined
    })
    view.flush()
    void view.content.offsetHeight
    const drawn = performance.now()
    return {
      document: loaded - start,
      surface: created - loaded,
      view: drawn - created,
      total: drawn - start
    }
  },
  close(): void {
    view.dispose()
    model.dispose()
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
