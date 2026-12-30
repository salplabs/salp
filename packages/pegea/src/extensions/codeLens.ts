import { part } from '../view/element'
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
  let pinned = false
  let found = new MarkBuffer()
  const layer = part('lenses', blockLayer)
  installStyle(`
.salp-code-drawn .salp-code-lenses{position:sticky;top:0}
.salp-code-lenses button{all:unset;position:absolute;white-space:nowrap;pointer-events:auto;font-size:.85em;color:var(--salp-code-label);cursor:pointer}
.salp-code-lenses button:empty{display:none}
.salp-code-lenses button:hover{color:var(--salp-code-link)}`)
  let dirty = false,
    visible = true
  const height = () => Math.max(18, view.lineHeight)
  function create() {
    const action = layer.appendChild(document.createElement('button')) as HTMLButtonElement & {
      row: number
      position: number
      collapsed: boolean
    }
    action.type = 'button'
    action.tabIndex = -1
    action.onclick = () => {
      if (lastLayout >= 0 && !dirty) source.open(action.position, action.row)
    }
    return action
  }
  const pool: ReturnType<typeof create>[] = []
  const refresh = () => resolve(!dirty && visible && pool.length ? 90 : undefined)
  const resolve = pause(async signal => {
    const answer = await source.counts(
      pool.map(s => s.row),
      signal
    )
    if (!answer || signal.aborted) return
    const version = layout.version
    for (const [i, action] of pool.entries()) {
      const n = answer[i]
      const value = n ? source.label(n) : ''
      action.collapsed = !value
      if (action.textContent !== value) action.textContent = value
      // Keep the mark so a later project update can restore a collapsed lens.
      layout.setFixedHeight(model.text.lineAt(action.position), value ? height() : 0)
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
  let lastFirst: number,
    lastEnd: number,
    lastLeft: number,
    lastBase: number,
    lastLayout = -1
  const draw = () => {
    const { vertical, horizontal } = view
    if (!pool.length && !marks.length) return
    // DOM rows move with native scrolling. A sticky GPU canvas advances only
    // when it draws, so move the entire lens layer on that same frame.
    layer.style.transform = view.renderer ? 'translateY(' + -vertical.position + 'px)' : ''
    const start = layout.lineAt(vertical.offset),
      end = layout.lineAt(vertical.offset + view.height - 1)
    const reposition =
      lastLeft !== horizontal.offset || lastBase !== vertical.base || lastLayout !== layout.version
    if (!reposition && start === lastFirst && end === lastEnd) return
    collect(start, end)
    const n = found.length
    let changed = n !== pool.length || lastLayout < 0
    lastFirst = start
    lastEnd = end
    lastLeft = horizontal.offset
    lastBase = vertical.base
    lastLayout = layout.version
    const h = height()
    // IDs track marks during edits. Across server responses the ID can
    // change, so match the new result to its tracked position instead.
    const kept = Array.from({ length: n }, (_, i) => {
      const j = pool.findIndex(s =>
        dirty ? s.row === found.value[i] : s.position === found.from[i]
      )
      return j < 0 ? undefined : pool.splice(j, 1)[0]
    })
    pool.unshift(...kept.map(slot => slot ?? pool.pop() ?? create()))
    for (const slot of pool.splice(n)) slot.remove()
    for (const [i, action] of pool.entries()) {
      const reuse = kept[i]
      action.row = found.value[i]!
      action.position = found.from[i]!
      const line = model.text.lineAt(action.position)
      if (!reuse) {
        changed = true
        action.collapsed = !layout.fixedHeight(line)
        action.textContent = ''
      }
      if (!reuse || reposition) {
        const x = (view.rows.get(line)?.indent ?? 0) * view.charWidth
        const y = layout.topOf(line) - vertical.base - h
        action.style.height = h + 'px'
        action.style.transform =
          'translate(' + Math.max(horizontal.position, x - horizontal.base) + 'px,' + y + 'px)'
      }
    }
    if (changed) refresh()
  }
  const reserve = (from: number, to: number) => {
    collect(from, to - 1)
    const lines = found.to
    const collapsed = new Set(pool.filter(s => s.collapsed).map(s => s.row))
    let n = 0
    for (let i = 0; i < found.length; i++) {
      if (collapsed.has(found.value[i]!)) continue
      const line = model.text.lineAt(found.from[i]!)
      if (lines[n - 1] !== line) lines[n++] = line
    }
    layout.fixedBlocks(from, to, lines.subarray(0, n), height())
    if (found.length > 1024) found = new MarkBuffer()
  }
  // An edit can open folds before the marks have moved. These lines wait for them.
  let text = model.text,
    opened = Infinity,
    below = Infinity
  layout.refreshFixed = (from, to) => {
    if (text === model.text) return reserve(from, to)
    opened = Math.min(opened, from)
    below = Math.min(below, layout.lineCount - to)
  }
  const load = pause(async signal => {
    const result = await source.places(signal)
    if (signal.aborted) return
    // After a failed request, the places are not known yet.
    if (!result) return void (dirty = true)
    const { lines, positions, ids } = result
    lastLayout = -1
    // Only the first dense result needs speculative space to anchor jumps.
    layout.fixedBlocks(
      0,
      layout.lineCount,
      lines,
      !marks.length && lines.length > 1 ? height() : undefined
    )
    // A single file-level lens at offset zero stays above the document.
    pinned = positions.length === 1 && positions[0] === 0
    marks.set(positions, positions, ids)
    dirty = false
    // The next edit already relies on the new IDs.
    view.requestRender()
    view.flush()
  })
  const render = view.onRendered(draw)
  const changed = model.subscribe(({ before, after, changes }) => {
    text = after
    if (!changes.length) return
    if (!pinned) marks.apply(changes)
    dirty = true
    resolve()
    // The edit split or joined lines, or opened folds.
    if (lastLayout !== layout.version)
      reserve(
        Math.min(opened, before.lineAt(changes[0]!.from)),
        after.lines - Math.min(below, before.lines - 1 - before.lineAt(changes.at(-1)!.to))
      )
    lastLayout = -1
    opened = below = Infinity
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
    const line = model.text.lineAt(mainRange(model.selection).head)
    if (!dirty) return pool.find(s => model.text.lineAt(s.position) === line)
  }
  return {
    refresh: () => (dirty ? load(500) : refresh()),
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
      layer.remove()
      layout.refreshFixed = undefined
      // Hidden lines keep their old heights until unfolded.
      const folds = layout.foldedLines()
      layout.unfoldAll()
      layout.fixedBlocks(0, layout.lineCount, empty, 0)
      layout.restoreFolds(folds)
      view.requestRender()
    }
  }
}
