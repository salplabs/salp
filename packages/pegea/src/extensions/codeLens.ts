import { empty } from '../buffers'
import { MarkSet, MarkBuffer } from '../marks/markSet'
import { mainRange } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { installStyle } from '../view/style'
import { afterPaint } from '../features/afterPaint'
import { pause } from './pause'

export interface LensPlaces {
  /** Sorted and unique by line. Positions point to the definition, not the line start. */
  lines: Int32Array
  positions: Int32Array
  ids: Int32Array
}
export interface LensSource {
  places(signal: AbortSignal): Promise<LensPlaces | undefined>
  counts(ids: number[], signal: AbortSignal): Promise<readonly (number | null)[] | undefined>
  label(count: number): string
  open(position: number, id: number): void
}
/** Only visible blocks have an element. Their heights live with the line breaks. */
export function codeLens(view: EditorView, source: LensSource) {
  const { model, layout, blockLayer } = view
  const marks = new MarkSet()
  const untrack = model.document.track(marks)
  let found = new MarkBuffer()
  const layer = document.createElement('div')
  layer.className = 'salp-code-lenses'
  blockLayer.append(layer)
  installStyle(`
.salp-code-drawn .salp-code-lenses{position:sticky;top:0}
.salp-code-lenses button{all:unset;position:absolute;white-space:nowrap;pointer-events:auto;font-size:.85em;color:var(--salp-code-label);cursor:pointer}
.salp-code-lenses button:empty{display:none}
.salp-code-lenses button:hover{color:var(--salp-code-link)}`)
  let dirty = false,
    visible = true
  const height = () => Math.max(18, view.lineHeight)
  function create() {
    const action = document.createElement('button')
    action.type = 'button'
    action.tabIndex = -1
    layer.append(action)
    const slot = { action, id: 0, position: -1 }
    action.onclick = () => {
      if (!dirty && slot.position >= 0) source.open(slot.position, slot.id)
    }
    return slot
  }
  const pool: ReturnType<typeof create>[] = []
  let used = 0
  const refresh = () => {
    resolve(!dirty && visible && used ? 90 : undefined)
  }
  const resolve = pause(async signal => {
    const answer = await source.counts(
      pool.slice(0, used).map(s => s.id),
      signal
    )
    if (!answer || signal.aborted) return
    const version = layout.version
    for (let i = 0; i < used; i++) {
      const { action, position } = pool[i]!
      const n = answer[i]
      const value = n ? source.label(n) : ''
      if (action.textContent !== value) action.textContent = value
      // Keep the mark so a later project update can restore a collapsed lens.
      layout.setFixedHeight(model.text.lineAt(position), value ? height() : 0)
    }
    if (version !== layout.version) {
      view.requestRender()
      view.flush()
    }
  })
  function collect(from: number, to: number) {
    const { text } = model
    found.clear()
    if (layout.isFolded)
      for (let line = from; line <= to; line = layout.moveBy(line, 1))
        marks.collect(text.lineStart(line), text.lineEnd(line), found)
    else marks.collect(text.lineStart(from), text.lineEnd(to), found)
  }
  let lastFirst = -1,
    lastEnd = -1,
    lastLeft = -1,
    lastBase = -1,
    lastLayout = -1
  const draw = () => {
    const { vertical, horizontal } = view
    if (!used && !marks.length) return
    // DOM rows move with native scrolling. A sticky GPU canvas advances only
    // when it draws, so move the entire lens layer on that same frame.
    layer.style.transform = view.renderer ? 'translateY(' + -vertical.position + 'px)' : ''
    const start = layout.lineAt(vertical.offset),
      end = layout.lineAt(vertical.offset + view.height - 1)
    const reposition =
      lastLeft !== horizontal.offset || lastBase !== vertical.base || lastLayout !== layout.version
    if (!reposition && start === lastFirst && end === lastEnd) return
    lastFirst = start
    lastEnd = end
    lastLeft = horizontal.offset
    lastBase = vertical.base
    lastLayout = layout.version
    const h = height()
    collect(start, end)
    const n = found.length
    let changed = n !== used
    // Rotate only the slot crossing the viewport edge.
    if (n && used > 1 && found.value[0] !== pool[0]!.id) {
      if (found.value[0] === pool[1]!.id) pool.push(pool.shift()!)
      else if (n > 1 && found.value[1] === pool[0]!.id)
        pool.unshift(n > pool.length ? create() : pool.pop()!)
      changed = true
    }
    for (let i = 0; i < n; i++) {
      const slot = (pool[i] ??= create())
      const { action } = slot
      const id = found.value[i]!
      const reuse = slot.position >= 0 && slot.id === id
      if (!reuse) {
        changed = true
        action.textContent = ''
        slot.id = id
      }
      slot.position = found.from[i]!
      if (!reuse || reposition) {
        const line = model.text.lineAt(slot.position)
        const x = (view.rows.get(line)?.indent ?? 0) * view.charWidth
        const y = layout.topOf(line) - vertical.base - h
        action.style.transform =
          'translate(' + Math.max(horizontal.position, x - horizontal.base) + 'px,' + y + 'px)'
        action.style.height = h + 'px'
      }
    }
    if (changed) {
      for (let i = n; i < pool.length; i++) {
        pool[i]!.position = -1
        pool[i]!.action.textContent = ''
      }
      used = n
      refresh()
    }
  }
  const reserve = (from: number, to: number) => {
    const { text } = model
    collect(from, to - 1)
    const lines = found.to
    let n = 0
    for (let i = 0; i < found.length; i++) {
      const line = text.lineAt(found.from[i]!)
      if (!n || lines[n - 1] !== line) lines[n++] = line
    }
    layout.fixedBlocks(from, to, lines.subarray(0, n), height())
    if (found.length > 1024) found = new MarkBuffer()
    refresh()
  }
  layout.refreshFixed = reserve
  const load = pause(async signal => {
    const result = await source.places(signal)
    if (signal.aborted) return
    dirty = false
    if (result) {
      lastLayout = -1
      marks.set(result.positions, result.positions, result.ids)
      // Single declarations need no speculative blank row while counts load.
      // Keep the bulk reservation for dense files so jumps preserve their anchor.
      const lines = result.lines
      const pending = lines.length === 1 && !pool[0]?.action.textContent
      layout.fixedBlocks(0, layout.lineCount, pending ? empty : lines, height())
      view.requestRender()
    }
    refresh()
  })
  const render = view.onRendered(draw)
  const changed = model.subscribe(({ before, after, changes }) => {
    if (!changes.length) return
    dirty = true
    lastLayout = -1
    resolve()
    if (before.lines !== after.lines || changes.some(c => c.insert.lines > 1))
      reserve(
        before.lineAt(changes[0]!.from),
        before.lineAt(changes.at(-1)!.to) + 1 + after.lines - before.lines
      )
    load(500)
  })
  const observer = new IntersectionObserver(entries => {
    visible = !!entries[0]?.isIntersecting
    refresh()
  })
  observer.observe(view.dom)
  const cancel = afterPaint(() => {
    if (!dirty) load(0)
    return load
  })
  function current() {
    const { text, selection } = model
    const line = text.lineAt(mainRange(selection).head)
    if (!dirty) return pool.find(s => s.position >= 0 && text.lineAt(s.position) === line)?.action
  }
  return {
    refresh,
    get title() {
      return current()?.textContent
    },
    show() {
      current()?.click()
    },
    dispose() {
      cancel()
      observer.disconnect()
      load()
      resolve()
      changed()
      render()
      untrack()
      layer.remove()
      layout.refreshFixed = undefined
      // Hidden lines keep their old heights until unfolded.
      const folds = layout.foldedLines()
      if (folds.length) layout.unfoldAll()
      layout.fixedBlocks(0, layout.lineCount, empty, 0)
      layout.restoreFolds(folds)
      view.requestRender()
    }
  }
}
