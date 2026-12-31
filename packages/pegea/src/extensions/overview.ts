import { afterPaint, reserveOverview } from '../features/afterPaint'
import { viewportOnly } from '../features/visibleMarks'
import type { MarkSet } from '../marks/markSet'
import type { Update } from '../model/document'
import { mainRange, rangeFrom } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { markStyle, paintColor, PALETTE } from '../view/palette'
import { gitChanges, selectedText } from './overviewSources'

type MapModule = typeof import('./minimap')
const lanes = [
  '',
  'gutter',
  'match',
  'match-selected',
  'hint',
  'info',
  'warning',
  'error',
  'added',
  'modified',
  'deleted'
]

/**
 * Keep the global ruler independent of the scrolling window of code. It belongs to the view, and
 * follows it from one document to the next.
 */
export function overview(map?: MapModule) {
  return (view: EditorView) => {
    const host = view.dom.parentElement!
    reserveOverview(host, map ? 'map' : 'marks')
    const stop = afterPaint(() => mount(view, map))
    return () => {
      stop()
      reserveOverview(host, '')
    }
  }
}
function mount(view: EditorView, map?: MapModule) {
  const { dom, layout } = view
  let { model } = view
  let forget: (() => void) | undefined
  const parent = dom.parentElement!
  const width = map?.width ?? 0
  const strip = document.createElement('div')
  strip.ariaHidden = 'true'
  strip.style.cssText =
    'display:flex;position:absolute;inset:0 0 0 auto;contain:strict;cursor:pointer;width:' +
    (width + 9) +
    'px'
  const canvas = document.createElement('canvas')
  const slider = document.createElement('div')
  const ruler = document.createElement('canvas')
  const ctx = ruler.getContext('2d')
  if (!ctx) return () => {}
  const colors: string[] = []
  const draw = map?.minimap(view, canvas, colors)
  canvas.width = width
  ruler.width = 9
  slider.style.cssText =
    'position:absolute;inset:0 0 auto;background:currentColor;opacity:.1;pointer-events:none'
  if (map) strip.append(canvas)
  strip.append(ruler, slider)
  const position = parent.style.position
  if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative'
  parent.append(strip)
  let pixels = new Uint8Array(0)
  let geometry = -1,
    known = 0,
    dirty: unknown = true
  let git = gitChanges.get(view)
  let gitVersion: number | undefined
  let versions = new Map<MarkSet, number>()
  let needle = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let scale = 1,
    thumb = 0,
    offset = 0,
    first = 0
  /** Text before this is not lower than what was looked up last. */
  let limit = 0
  function pixel(line: number, at = 0) {
    const visible = layout.visibleLine(line)
    const segment =
      at && layout.rowsOf(line) > 1 ? view.segmentOf(line, at - model.text.lineStart(line)) : 0
    const y = Math.min(
      view.height - 1,
      Math.floor((layout.topOf(visible) + segment * view.lineHeight) * scale)
    )
    const next = layout.lineAt((y + 1) / scale)
    limit = next > line ? model.text.lineStart(next) : 0
    return y
  }
  function paint() {
    timer = undefined
    ctx!.clearRect(0, 0, 9, view.height)
    for (let i = 0; i < pixels.length; i++) {
      const c = pixels[i]!
      if (!c) continue
      ctx!.fillStyle = colors[PALETTE.indexOf(lanes[c]!)]!
      ctx!.fillRect((i % 3) * 3, (i / 3) | 0, 3, 3)
    }
  }
  function* collect(sets: MarkSet[]) {
    const { text, selection } = model
    let value = -1,
      color = 0,
      y = 0
    for (const set of sets) {
      limit = 0
      for (let chunk = 0; chunk < set.chunkFrom(Infinity); chunk++) {
        const base = set.startOf(chunk)
        for (let i = chunk * 768, last = i + set.counts[chunk]! * 3; i < last; i += 3) {
          if (value !== set.marks[i + 2]) {
            value = set.marks[i + 2]!
            color = lanes.indexOf(PALETTE[paintColor(markStyle(value).paint)]!)
          }
          if (color < 1) continue
          const at = base + set.marks[i]!
          if (at >= limit) y = pixel(text.lineAt(at), at)
          const index = y * 3 + (color >= 4 ? 2 : 1)
          if (color > pixels[index]!) pixels[index] = color
        }
        yield
      }
    }
    if (git)
      for (let i = 0; i < git.length; i++) {
        const [oldFrom, oldTo, from = 0, to = 0] = git.positions.subarray(i * 4)
        const start = pixel(Math.min(text.lines - 1, from))
        const last = to > from ? pixel(to - 1) : start
        const kind = from === to ? 10 : oldFrom === oldTo ? 8 : 9
        for (let y = start; y <= last; y++) pixels[y * 3] = kind
        yield
      }
    if (needle) {
      const selected = rangeFrom(mainRange(selection))
      for (let i = 0; i < text.length; i += 32768) {
        const chunk = text.slice(i, Math.min(text.length, i + 32768 + needle.length - 1))
        for (let at = chunk.indexOf(needle); at >= 0;) {
          const pos = i + at
          at += needle.length
          if (pos !== selected) {
            pixels[pixel(text.lineAt(pos), pos) * 3 + 1] ||= 1
            // One hit per pixel is enough.
            if (limit) at = limit - i
          }
          at = chunk.indexOf(needle, at)
        }
        yield
      }
    }
  }

  // Runs in the frame of the editor. Another frame for the strip would cost more than drawing it.
  const render = () => {
    const { height, lineHeight } = view
    if (!height) return
    // Another document gets the elements of the last one, which are there from its first frame.
    if (!forget || model !== view.model) {
      forget?.()
      model = view.model
      forget = model.document.subscribe(updated)
    }
    const reset = pixels.length !== height * 3 || !colors.length
    if (reset) {
      const style = getComputedStyle(dom)
      PALETTE.forEach((name, i) => (colors[i] = style.getPropertyValue('--salp-code-' + name)))
      pixels = new Uint8Array(height * 3)
      ruler.height = height
    }
    const next = gitChanges.get(view)
    if (git !== next || gitVersion !== next?.geometry) {
      git = next
      dirty = true
      gitVersion = git?.geometry
    }
    const wanted = selectedText.get(view) ?? ''
    const sets = view.shownMarks.filter(set => !viewportOnly.has(set))
    let total = 0
    for (const set of sets) {
      total += set.length
      dirty ||= versions.get(set) !== set.version
    }
    if (
      reset ||
      dirty ||
      geometry !== layout.version ||
      total !== known ||
      wanted !== needle ||
      sets.length !== versions.size
    ) {
      dirty = false
      known = total
      versions = new Map(sets.map(set => [set, set.version]))
      geometry = layout.version
      needle = wanted
      scale = height / layout.height
      clearTimeout(timer)
      timer = undefined
      pixels.fill(0)
      if (!total && !needle && !git?.length) paint()
      else {
        const work = collect(sets)
        const step = () => {
          // New marks and changes ask for a render, which starts again.
          if (geometry !== layout.version || dirty) return
          const end = performance.now() + 1
          do {
            if (work.next().done) return paint()
          } while (performance.now() < end)
          timer = setTimeout(step, 0)
        }
        if (needle) timer = setTimeout(step, 120)
        else step()
      }
    }
    const extent = Math.max(0, layout.height - height)
    const ratio = extent ? Math.min(1, view.scrollTop / extent) : 0
    if (draw) {
      first = Math.round(Math.max(0, layout.height / lineHeight - (height >> 1)) * ratio)
      draw.render(first, reset)
    }
    const size = Math.min(height, Math.max(8, height * (draw ? 2 / lineHeight : scale)))
    if (thumb !== size) slider.style.height = (thumb = size) + 'px'
    // A short file fills only the top of the map. Use the same travel for dragging.
    const travel = Math.min(height - thumb, draw ? (extent * 2) / lineHeight : height)
    rate = travel ? extent / travel : 0
    const y = Math.round(ratio * travel)
    if (y !== offset) slider.style.transform = 'translateY(' + (offset = y) + 'px)'
  }
  let grab = 0,
    rate = 0
  const localY = (e: PointerEvent) => e.clientY - strip.getBoundingClientRect().top
  function scroll(top: number) {
    const y = Math.max(0, Math.min(layout.height - view.height, top))
    const line = layout.lineAt(y)
    view.scrollToLine(line, y - layout.topOf(line))
  }
  strip.onpointerdown = e => {
    if (e.button || !rate) return
    e.preventDefault()
    strip.setPointerCapture(e.pointerId)
    const y = localY(e)
    if (y < offset || y > offset + thumb || e.target === ruler)
      scroll((e.target === ruler ? y / scale : (first + y / 2) * view.lineHeight) - view.height / 2)
    grab = y - view.scrollTop / rate
  }
  strip.onpointermove = e => {
    if (strip.hasPointerCapture(e.pointerId)) scroll((localY(e) - grab) * rate)
  }
  // The layout knows the change by now, because the model gets it first.
  const updated = (update: Update) => {
    const { before, after, changes } = update
    draw?.update(update)
    // One edit that keeps the number of lines moves no mark to another pixel.
    // Drawing that is under way starts again.
    dirty ||=
      timer ||
      needle ||
      changes.length !== 1 ||
      before.lines !== after.lines ||
      layout.rowsOf(before.lineAt(changes[0]!.from)) > 1
  }
  const stop = view.onRendered(render)
  const theme = new MutationObserver(() => {
    colors.length = 0
    dirty = true
    view.requestRender()
  })
  theme.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme']
  })
  view.requestRender()
  return () => {
    clearTimeout(timer)
    forget?.()
    stop()
    theme.disconnect()
    strip.remove()
    parent.style.position = position
  }
}
