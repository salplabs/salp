import { viewportOnly } from '../features/visibleMarks'
import type { MarkSet } from '../marks/markSet'
import { mainRange, rangeFrom } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { markStyle, paintColor, PALETTE } from '../view/palette'
import { gitChanges, selectedText } from './overviewSources'

type MapModule = typeof import('./minimap')
const lanes = [
  '',
  'same-text',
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

/** Keep the global ruler independent of the scrolling window of code. */
export function overview(map?: MapModule) {
  return (view: EditorView) => {
    const { dom, layout, model } = view
    const parent = dom.parentElement!
    const width = map?.width ?? 0
    const strip = document.createElement('div')
    strip.setAttribute('aria-hidden', 'true')
    strip.style.cssText =
      'position:absolute;right:0;top:0;bottom:0;touch-action:none;cursor:pointer;overflow:hidden;width:' +
      (width + 9) +
      'px'
    const canvas = document.createElement('canvas')
    const slider = document.createElement('div')
    const ruler = document.createElement('canvas')
    const ctx = ruler.getContext('2d', { willReadFrequently: true })
    if (!ctx) return () => {}
    const colors: string[] = []
    const draw = map?.minimap(view, canvas, colors)
    canvas.width = width
    ruler.width = 9
    slider.style.cssText =
      'position:absolute;top:0;left:0;right:0;background:currentColor;opacity:.13;pointer-events:none'
    if (map) strip.append(canvas)
    strip.append(ruler, slider)
    const old = dom.style.width
    const position = parent.style.position
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative'
    dom.style.width = 'calc(100% - ' + (width + 9) + 'px)'
    parent.append(strip)
    let pixels = new Uint8Array(0)
    let stamp = -1,
      geometry = -1,
      dirty = true
    let git = gitChanges.get(view)
    const invalidate = () => {
      dirty = true
      view.requestRender()
    }
    let unsubscribe = git?.subscribe(invalidate)
    const versions = new Map<MarkSet, number>()
    let needle = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let scale = 1,
      thumb = 0,
      offset = 0,
      first = 0
    function pixel(line: number, at?: number) {
      const visible = layout.visibleLine(line)
      const segment =
        at !== undefined && line === visible && layout.rowsOf(line) > 1
          ? view.segmentOf(line, at - model.text.lineStart(line))
          : 0
      return Math.min(
        view.height - 1,
        Math.floor((layout.topOf(visible) + segment * view.lineHeight) * scale)
      )
    }
    function paint() {
      ctx!.clearRect(0, 0, 9, view.height)
      for (let i = 0; i < pixels.length; i++) {
        const c = pixels[i]!
        if (!c) continue
        ctx!.fillStyle = colors[PALETTE.indexOf(c === 1 ? 'gutter' : lanes[c]!)]!
        ctx!.fillRect((i % 3) * 3, Math.floor(i / 3), 3, 3)
      }
    }
    function* collect() {
      const { text, selection } = model
      for (const set of versions.keys()) {
        const chunks = set.chunkFrom(Infinity)
        for (let chunk = 0; chunk < chunks; chunk++) {
          const base = set.startOf(chunk)
          for (let i = chunk * 768, end = i + set.counts[chunk]! * 3; i < end; i += 3) {
            const color = lanes.indexOf(PALETTE[paintColor(markStyle(set.marks[i + 2]!).paint)]!)
            if (color < 1) continue
            const at = base + set.marks[i]!
            const index = pixel(text.lineAt(at), at) * 3 + (color >= 4 ? 2 : 1)
            if (color > pixels[index]!) pixels[index] = color
          }
          yield
        }
      }
      if (git)
        for (let i = 0; i < git.length; i++) {
          const change = git.at(i)
          const start = pixel(Math.min(text.lines - 1, change.from))
          const last = pixel(
            Math.max(0, Math.min(text.lines - 1, Math.max(change.from, change.to - 1)))
          )
          for (let y = start; y <= last; y++) pixels[y * 3] = lanes.indexOf(change.kind)
          if (i % 128 === 127) yield
        }
      if (needle) {
        const selected = rangeFrom(mainRange(selection))
        for (let i = 0; i < text.length; i += 32768) {
          const chunk = text.slice(i, Math.min(text.length, i + 32768 + needle.length - 1))
          for (let at = chunk.indexOf(needle); at >= 0;) {
            const pos = i + at
            if (pos !== selected) {
              const y = pixel(text.lineAt(pos), pos)
              pixels[y * 3 + 1] ||= 1
              // One hit per pixel is enough.
              const next = layout.lineAt((y + 1) / scale)
              if (next > text.lineAt(pos)) {
                at = chunk.indexOf(needle, text.lineStart(next) - i)
                continue
              }
            }
            at = chunk.indexOf(needle, at + needle.length)
          }
          yield
        }
      }
    }
    const render = () => {
      const { height, lineHeight } = view
      if (!height) return
      const reset = height !== pixels.length / 3 || colors.length !== PALETTE.length
      if (reset) {
        const style = getComputedStyle(dom)
        PALETTE.forEach((name, i) => (colors[i] = style.getPropertyValue('--salp-code-' + name)))
        pixels = new Uint8Array(height * 3)
        ruler.height = height
        if (map) canvas.height = height
      }
      const next = gitChanges.get(view)
      if (git !== next) {
        unsubscribe?.()
        git = next
        unsubscribe = git?.subscribe(invalidate)
        dirty = true
      }
      const wanted = selectedText.get(view) ?? ''
      let count = 0
      for (const set of view.shownMarks) {
        if (viewportOnly.has(set)) continue
        count++
        if (versions.get(set) !== set.version) dirty = true
      }
      if (
        reset ||
        dirty ||
        geometry !== layout.version ||
        stamp !== model.document.version ||
        wanted !== needle ||
        count !== versions.size
      ) {
        dirty = false
        stamp = model.document.version
        geometry = layout.version
        needle = wanted
        scale = height / layout.height
        versions.clear()
        for (const set of view.shownMarks)
          if (!viewportOnly.has(set)) versions.set(set, set.version)
        clearTimeout(timer)
        pixels.fill(0)
        const work = collect()
        const step = () => {
          if (
            stamp !== model.document.version ||
            geometry !== layout.version ||
            git !== gitChanges.get(view) ||
            dirty
          )
            return
          for (const [set, version] of versions) if (set.version !== version) return
          const end = performance.now() + 1
          do {
            if (work.next().done) {
              paint()
              return
            }
          } while (performance.now() < end)
          timer = setTimeout(step, 0)
        }
        timer = setTimeout(step, needle ? 120 : 0)
      }
      const extent = Math.max(0, layout.height - height)
      const ratio = extent ? Math.min(1, view.scrollTop / extent) : 0
      const rows = Math.floor(height / 2)
      first = Math.round(Math.max(0, layout.height / lineHeight - rows) * ratio)
      draw?.render(first, reset)
      thumb = Math.min(height, Math.max(8, draw ? (height * 2) / lineHeight : height * scale))
      offset = draw
        ? Math.min(height - thumb, Math.max(0, (view.scrollTop / lineHeight - first) * 2))
        : ratio * (height - thumb)
      slider.style.height = thumb + 'px'
      slider.style.transform = 'translateY(' + offset + 'px)'
    }
    let grab = 0
    function scroll(top: number) {
      const y = Math.max(0, Math.min(layout.height - view.height, top))
      const line = layout.lineAt(y)
      view.scrollToLine(line, y - layout.topOf(line))
    }
    strip.onpointerdown = e => {
      if (e.button) return
      e.preventDefault()
      strip.setPointerCapture(e.pointerId)
      const y = e.clientY - strip.getBoundingClientRect().top
      grab = y - offset
      if (grab < 0 || grab > thumb || e.target === ruler) {
        scroll(
          (e.target === ruler ? y / scale : (first + y / 2) * view.lineHeight) - view.height / 2
        )
        grab = thumb / 2
      }
    }
    strip.onpointermove = e => {
      if (strip.hasPointerCapture(e.pointerId))
        scroll(
          ((e.clientY - strip.getBoundingClientRect().top - grab) /
            Math.max(1, view.height - thumb)) *
            (layout.height - view.height)
        )
    }
    const stop = view.onRendered(render)
    const theme = new MutationObserver(() => {
      colors.length = 0
      invalidate()
    })
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    view.requestRender()
    return () => {
      clearTimeout(timer)
      draw?.stop()
      stop()
      unsubscribe?.()
      theme.disconnect()
      strip.remove()
      dom.style.width = old
      parent.style.position = position
    }
  }
}
