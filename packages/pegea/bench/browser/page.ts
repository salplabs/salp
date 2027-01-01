import { stickyLines } from '../../src/extensions/stickyLines'
import { showDirectives } from '../../src/extensions/directives'
import { Search } from '../../src/extensions/search'
import { ChangeMarkers, LineChanges } from '../../src/extensions/git'
import { peek } from '../../src/extensions/peek'
import { insertText } from '../../src/model/commands'
import { codeLens } from '../../src/extensions/codeLens'
import { drag } from '../../src/extensions/drag'
import { selectionMatches } from '../../src/extensions/selectionMatches'
import { reserveOverview } from '../../src/features/afterPaint'
import * as map from '../../src/extensions/minimap'
import { overview } from '../../src/extensions/overview'
import { guides } from '../../src/extensions/guides'
import { EditorDocument, EditorModel, EditorView, singleSelection } from '../../src/index'
import { manifestLanguage } from '../../src/lexer'
import { Text } from '../../src/text/text'
import { molang } from '../../src/language/molang'
import { jsonSpec, molangSpec, squirrel } from '../../src/lexer/examples'
import { json } from '../../src/language/json'
import { connectGpu, drawWithGpu } from '../../src/gpu'

/** The page that `bench/browser.mjs` drives. */
let view: EditorView
let model: EditorModel
let text = ''
let language = json

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

const numbers = new Int32Array(4096)
let probed = 0
let probes = 0

/**
 * Always the same work, so its time says how fast the processor runs right now. That can change
 * threefold from one moment to the next, so every measured frame has a probe of its own.
 */
function probe(): number {
  const start = performance.now()
  let hash = 1
  for (let index = 0; index < 100_000; index++) {
    hash = Math.imul(hash ^ index, 16_777_619)
    numbers[(hash >>> 8) & 4095]! += hash
  }
  const time = performance.now() - start
  probed += time
  probes++
  return time
}

const actions = {
  scroll: () => void (view.dom.scrollTop += view.lineHeight),
  // Turns back before it reaches an end of the text, where there would be nothing to draw.
  jump: (frame: number) => void (view.dom.scrollTop += (frame % 30 < 15 ? 3 : -3) * view.height)
}

const bench = {
  isReady: true,
  /** A change at the beginning changes the state at the far end of every chunk. */
  distantEdit() {
    const language = manifestLanguage('Squirrel', squirrel)
    const source = Text.of('local value = "text";\n'.repeat(50000), language)
    const opening = source.create('/*')
    const times: number[] = []
    for (let i = 0; i < 101; i++) {
      const start = performance.now()
      const edited = source.replace(0, 0, opening)
      if (!language.isBlockComment!(edited.stateAt(edited.length - 1)))
        throw new Error('Lost comment state')
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    return { median: times[50]!, p95: times[95]!, max: times[100]! }
  },
  nextFrame,
  /** Probes in the next frame. */
  async probeFrame(): Promise<void> {
    await nextFrame()
    probe()
  },
  /** Lets the browser optimize the probe, which would seem slow until then. */
  async warmUp(): Promise<void> {
    if (!crossOriginIsolated) throw new Error('The clock of this page is too coarse for probes')
    for (let index = 0; index < 300; index++) {
      if (index % 5 === 0) await nextFrame()
      probe()
    }
  },
  /** How long the probes since the last call took, and how many there were. */
  takeProbes(): { time: number; count: number } {
    const taken = { time: probed, count: probes }
    probed = probes = 0
    return taken
  },
  async peekCost(gpu: boolean) {
    const line = model.text.lines >> 1
    const target = model.text.lineStart(line)
    const a = performance.now()
    const preview = peek(view, model.text, language, line - 3, target, 7, async () => ({
      document: model.document,
      release() {},
      retainUnsaved() {}
    }))
    preview.element.style.position = 'fixed'
    preview.element.style.inset = '10px 0 auto'
    document.body.append(preview.element)
    const height = preview.element.offsetHeight
    const b = performance.now()
    await preview.edit()
    const inner = preview.view!
    if (!!inner.renderer !== gpu || (inner.renderer && inner.renderer === view.renderer))
      throw Error('wrong preview renderer')
    inner.flush()
    if (preview.element.offsetHeight !== height || inner.scrollPosition.line !== line - 3)
      throw Error('preview moved')
    const c = performance.now()
    insertText(inner.model, 'x')
    view.flush()
    inner.flush()
    void inner.content.offsetHeight
    const d = performance.now()
    inner.model.undo()
    preview.close()
    view.flush()
    return [b - a, c - b, d - c]
  },
  length: () => model.text.length,
  lensRows: () => view.layout.height / view.lineHeight - model.text.lines,
  generate(size: number, kind = 'json', compiled = false): void {
    language = kind === 'molang' ? (compiled ? molangSpec : molang) : compiled ? jsonSpec : json
    if (kind === 'mixed') {
      const row = '  "世界": "é ⭐️ 東京 👩‍💻",\n  "مرحبا": "العالم 123",\n  "name": "aאבג字",\n'
      text = row.repeat(Math.ceil(size / row.length))
      return
    }
    if (kind === 'molang') {
      const expression = 'return math.sin(query.anim_time * 90) + variable.speed * 0.25; // speed\n'
      text = expression.repeat(Math.ceil(size / expression.length))
      return
    }
    const lines = ['{']
    for (let index = 0, length = 0; length < size; index++) {
      const line = `  "minecraft:thing_${index}": { "value": ${index}, "name": "entry ${index}", "on": true },`
      lines.push(line)
      length += line.length + 1
    }
    text = `${lines.join('\n')}\n  "end": true\n}\n`
  },
  /** Milliseconds from having the text to having drawn it, and what they were spent on. */
  async open(usesGpu: boolean, mode = ''): Promise<Record<string, number>> {
    for (let index = 0; index < 5; index++) probe()
    const start = performance.now()
    model = new EditorModel(new EditorDocument(text, language))
    const loaded = performance.now()
    if (usesGpu && !(await connectGpu())) throw new Error('This browser has no WebGPU')
    const connected = performance.now()
    const host = document.getElementById('editor')!
    const full = mode === 'full'
    const lenses = mode === 'many' || mode === 'lens' || full
    const git = full || mode === 'git',
      search = full || mode === 'search',
      sticky = full || mode === 'sticky'
    if (full) mode = 'map'
    reserveOverview(host, '')
    if (mode === 'map' || mode === 'marks') reserveOverview(host, mode)
    view = new EditorView(host, model)
    view.use(guides)
    if (sticky) view.use(stickyLines(4))
    if (git)
      view.use(v => {
        const changes = new LineChanges(model.document)
        changes.base = model.text
        const markers = new ChangeMarkers(v, changes)
        return () => {
          markers.dispose()
          changes.dispose()
        }
      })
    if (search)
      view.use(v => {
        const search = new Search(v)
        search.query = { text: 'thing_1234' }
        return () => search.dispose()
      })
    if (full) {
      view.use(showDirectives)
      view.use(drag)
      view.use(selectionMatches)
    }
    if (lenses) {
      view.use(v => {
        const count = mode === 'many' ? 10000 : 80
        const l = codeLens(v, {
          async places() {
            const lines = Int32Array.from({ length: count }, (_, i) =>
              Math.floor((i * v.model.text.lines) / count)
            )
            return {
              lines,
              positions: Int32Array.from(lines, n => v.model.text.lineStart(n)),
              ids: lines
            }
          },
          async counts(ids) {
            return ids.map(() => 3)
          },
          label: n => n + ' usages',
          open() {}
        })
        return l.dispose
      })
    }
    if (mode === 'map' || mode === 'marks') view.use(overview(mode === 'map' ? map : undefined))
    if (usesGpu) drawWithGpu(view)
    view.flush()
    void view.content.offsetHeight
    const drawn = performance.now()
    for (let index = 0; index < 5; index++) probe()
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
  /** Same view and input, different document, as on a tab switch in the IDE. */
  switchToSmall() {
    view.input.element.blur()
    const old = model
    model = new EditorModel(new EditorDocument('small', language))
    view.open(model)
    view.flush()
    old.dispose()
    text = ''
    if (view.rows.all[0]?.text !== 'small') throw Error('failed to switch documents')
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
      probe()
    }
    await nextFrame()
  },
  /**
   * Milliseconds of the main thread for the frame that takes longer than 98 % of the others, as
   * measured and in probes. Work that only some frames do hides in an average, but is what makes
   * scrolling stutter.
   */
  async slowest(
    action: keyof typeof actions,
    frames: number
  ): Promise<{ time: number; probes: number; raw: Record<string, number> }> {
    const times: { time: number; probes: number }[] = []
    const { port1, port2 } = new MessageChannel()
    let start = 0
    // The browser gets to a message once it has painted.
    port1.onmessage = () => {
      const time = performance.now() - start
      times.push({ time, probes: time / probe() })
    }
    for (let frame = 0; frame < frames; frame++) {
      await nextFrame()
      start = performance.now()
      port2.postMessage(0)
      actions[action](frame)
    }
    await nextFrame()
    port1.close()
    const raw = times.map(sample => sample.time).sort((a, b) => a - b)
    const slowest = times.sort((a, b) => a.probes - b.probes)[Math.floor(frames * 0.98)]!
    return {
      ...slowest,
      raw: { median: raw[frames >> 1]!, p95: raw[Math.ceil(frames * 0.95) - 1]!, max: raw.at(-1)! }
    }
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
