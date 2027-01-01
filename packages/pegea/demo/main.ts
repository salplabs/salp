import { peek } from '../src/extensions/peek'
import { suggestions } from '../src/extensions/suggestions'
import { guides } from '../src/extensions/guides'
import {
  defineColor,
  defineMark,
  EditorDocument,
  EditorModel,
  EditorView,
  LabelSet,
  MarkSet,
  paintOf,
  plainText,
  singleSelection,
  WAVE
} from '../src/index'
import { loadFile, toBlob, type LineEnding } from '../src/files/files'
import { connectGpu, drawWithGpu } from '../src/gpu'
import { json } from '../src/language/json'
import { runBenchmark } from './benchmark'
import { loadSample, SAMPLES } from './samples'

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const samplePicker = get<HTMLSelectElement>('sample')
const paintPicker = get<HTMLSelectElement>('paint')
const filePicker = get<HTMLInputElement>('file')
const lineField = get<HTMLInputElement>('line')
const report = get('report')
const status = get('status')
const parameters = new URLSearchParams(location.search)

for (const [value, { name }] of Object.entries(SAMPLES)) samplePicker.add(new Option(name, value))
samplePicker.value = parameters.get('sample') ?? 'small'
paintPicker.value = parameters.get('paint') ?? 'dom'

let model = new EditorModel()
let view: EditorView | undefined
let ending: LineEnding = '\n'
let fileName = 'sample.json'
let loading = new AbortController()
let loadingNote = ''
const renderTimes: number[] = []

/** Everything at once, to see and measure what decorations cost. */
const decorations = parameters.has('marks')
const WAVE_MARK = defineMark({ paint: paintOf(defineColor('invalid'), WAVE), place: 'under' })
const MATCH_MARK = defineMark({ paint: defineColor('selection'), place: 'text' })
const CHANGE_MARK = defineMark({ paint: defineColor('string'), place: 'stripe' })
const ICON_MARK = defineMark({ paint: defineColor('invalid'), place: 'icon' })

function decorate(view: EditorView): void {
  const { text } = view.model
  const every = (step: number, length: number, value: number) => {
    const from = Int32Array.from({ length: Math.floor(text.length / step) }, (_, at) => at * step)
    const marks = new MarkSet()
    marks.set(
      from,
      from.map(at => at + length),
      from.map(() => value)
    )
    return marks
  }
  view.showMarks(every(400, 8, WAVE_MARK))
  view.showMarks(every(150, 5, MATCH_MARK))
  view.showMarks(every(2000, 300, CHANGE_MARK))
  view.showMarks(every(1700, 1, ICON_MARK))
  view.showColors(every(130, 9, 8))
  const labels = new LabelSet()
  const count = Math.floor(text.length / 900)
  labels.setLabels(
    Int32Array.from({ length: count }, (_, at) => at * 900 + 30),
    Array.from({ length: count }, (_, at) =>
      at % 2 ? { text: 'hint: ' } : { text: '  ', swatch: `hsl(${(at * 47) % 360} 80% 60%)` }
    )
  )
  view.showLabels(labels)
  const comment = document.createElement('div')
  comment.textContent = 'A block between two lines'
  comment.style.cssText = 'padding:12px;background:#8884;font-family:system-ui'
  view.addBlock(5, false, comment)
}

let preview: ReturnType<typeof peek> | undefined
let suggestion: ReturnType<typeof suggestions> | undefined
get('peek').onclick = () => {
  if (!view) return
  preview?.close()
  const { document, text, language, selection } = model
  const target = selection.ranges[selection.main]!.head
  preview = peek(
    view,
    text,
    language,
    Math.max(0, text.lineAt(target) - 3),
    target,
    7,
    async () => ({
      document,
      release() {},
      retainUnsaved() {
        loadingNote = 'Download to save changes'
      }
    })
  )
  get('preview').append(preview.element)
  preview.element.focus()
}
get('suggest').onclick = () => {
  if (!view) return
  suggestion?.dispose()
  suggestion = suggestions(
    view,
    async () => '"example": true,\n"count": 1',
    () => false
  )
  view.focus()
}
get('accept').onclick = () => suggestion?.accept()
get('dismiss').onclick = () => suggestion?.dismiss()
let shown = 0
async function show(next: EditorModel): Promise<void> {
  model = next
  const turn = ++shown
  const paint = paintPicker.value
  if (paint === 'gpu') {
    if (!(await connectGpu())) loadingNote = 'WebGPU is not available here, so the DOM renders'
    // Another document or renderer was chosen in the meantime.
    if (turn !== shown) return
  }
  preview?.close()
  suggestion?.dispose()
  preview = suggestion = undefined
  view?.dispose()
  view = new EditorView(get('editor'), model, {
    wraps: parameters.has('wrap'),
    onRender: duration => {
      renderTimes.push(duration)
      if (renderTimes.length > 240) renderTimes.shift()
    }
  })
  view.use(guides)
  if (paint === 'gpu') drawWithGpu(view)
}

async function open(load: (signal: AbortSignal) => Promise<LineEnding | void>, next: EditorModel) {
  loading.abort()
  const { signal } = (loading = new AbortController())
  await show(next)
  try {
    ending = (await load(signal)) ?? '\n'
    if (decorations && view) decorate(view)
    loadingNote = ''
  } catch (error) {
    if (!signal.aborted) loadingNote = String(error)
  }
}
const onProgress = (loaded: number, total: number) => {
  loadingNote = loaded < total ? `loading ${Math.floor((loaded / total) * 100)}%` : ''
}

const openSample = () => {
  fileName = 'sample.json'
  const next = new EditorModel(new EditorDocument('', json))
  return open(
    signal => loadSample(SAMPLES[samplePicker.value]!, next.document, signal, onProgress),
    next
  )
}

samplePicker.addEventListener('change', openSample)
paintPicker.addEventListener('change', () => void show(model))
filePicker.addEventListener('change', () => {
  const file = filePicker.files?.[0]
  if (!file) return
  fileName = file.name
  const language = /\.(json|jsonc|material)$/i.test(file.name) ? json : plainText
  const next = new EditorModel(new EditorDocument('', language))
  void open(signal => loadFile(file, next.document, { signal, onProgress }), next)
})
lineField.addEventListener('change', () => {
  const line = Math.max(1, Math.min(lineField.valueAsNumber || 1, model.text.lines))
  model.select(singleSelection(model.text.lineStart(line - 1)))
  view?.focus()
  view?.reveal()
})
get('save').addEventListener('click', () => {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(toBlob(model.text, ending))
  link.download = fileName
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
})

async function benchmark() {
  if (!view) return
  report.hidden = false
  report.textContent = 'Running for about 12 seconds…'
  const { refreshRate, results } = await runBenchmark(view, model)
  const ms = (value: number) => value.toFixed(2).padStart(8)
  report.textContent = [
    `${Math.round(refreshRate)} Hz, ${paintPicker.value}, ${model.text.length.toLocaleString('en')} characters`,
    'Script and layout in ms    mean     p99   late frames',
    ...results.map(
      ({ name, work, late, frames }) =>
        `${name.padEnd(21)}${ms(work.mean)}${ms(work.p99)}   ${late} of ${frames}`
    )
  ].join('\n')
  return { refreshRate, results }
}
get('benchmark').addEventListener('click', benchmark)

setInterval(() => {
  const { text, selection } = model
  const { head } = selection.ranges[selection.main]!
  const line = text.lineAt(head)
  const sorted = renderTimes.toSorted((a, b) => a - b)
  const slow = sorted[Math.floor(sorted.length * 0.99)]
  status.textContent = [
    `Line ${(line + 1).toLocaleString('en')} of ${text.lines.toLocaleString('en')}`,
    `column ${(head - text.lineStart(line) + 1).toLocaleString('en')}`,
    ...(selection.ranges.length > 1 ? [`${selection.ranges.length} carets`] : []),
    ...(slow === undefined ? [] : [`rendering p99 ${slow.toFixed(1)} ms`]),
    ...(loadingNote ? [loadingNote] : [])
  ].join(' · ')
}, 250)

declare global {
  interface Window {
    salpEditor: { open: typeof openSample; benchmark: typeof benchmark; view(): EditorView }
  }
}
window.salpEditor = { open: openSample, benchmark, view: () => view! }
void openSample()
