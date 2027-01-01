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
  /** By mark: the row of the server, and whether its line has no space for a label. */
  let ids: Int32Array = empty
  let bare = new Uint8Array()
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
      mark: number
      position: number
    }
    action.type = 'button'
    action.tabIndex = -1
    action.onclick = () => {
      if (lastLayout >= 0 && !dirty) source.open(action.position, ids[action.mark]!)
    }
    return action
  }
  const pool: ReturnType<typeof create>[] = []
  const spare: typeof pool = []
  const refresh = () =>
    resolve(lastLayout >= 0 && !dirty && visible && pool.length ? 90 : undefined)
  const resolve = pause(async signal => {
    const answer = await source.counts(
      pool.map(s => ids[s.mark]!),
      signal
    )
    if (!answer || signal.aborted) return
    const version = layout.version
    for (const [i, action] of pool.entries()) {
      const n = answer[i]
      const value = n ? source.label(n) : ''
      bare[action.mark] = value ? 0 : 1
      if (action.textContent !== value) action.textContent = value
      // Keep the mark so a later project update can restore a collapsed lens.
      layout.setFixedHeight(model.text.lineAt(action.position), value ? height() : 0)
    }
    if (version !== layout.version) {
      view.requestRender()
      view.flush()
    }
  })
  /**
   * Finds the mark of each line, and turns the ends of the marks into their lines. Without
   * hidden lines, it goes from line to line, so it is for the few lines on the screen.
   */
  function collect(from: number, to: number, withHidden = true) {
    const { text } = model
    if (found.from.length > 1024) found = new MarkBuffer()
    found.clear()
    if (withHidden || !layout.isFolded) marks.collect(text.lineStart(from), text.lineEnd(to), found)
    else
      for (let line = from; line <= to; line = layout.moveBy(line, 1))
        marks.collect(text.lineStart(line), text.lineEnd(line), found)
    let n = 0
    for (let i = 0; i < found.length; i++) {
      const line = text.lineAt(found.from[i]!)
      if (n && found.to[n - 1] === line) {
        if (found.from[n - 1] !== found.from[i]) continue
        // The text between two marks is gone, and the last one belongs to what is left.
        n--
      }
      found.from[n] = found.from[i]!
      found.value[n] = found.value[i]!
      found.to[n++] = line
    }
    return (found.length = n)
  }
  let lastFirst: number,
    lastEnd: number,
    lastLeft: number,
    lastBase: number,
    lastLayout = -1
  const draw = () => {
    const { vertical, horizontal } = view
    if (!pool.length && !marks.length) return void (lastLayout = layout.version)
    // DOM rows move with native scrolling. A sticky GPU canvas advances only
    // when it draws, so move the entire lens layer on that same frame.
    layer.style.transform = view.renderer ? 'translateY(' + -vertical.position + 'px)' : ''
    const start = layout.lineAt(vertical.offset),
      end = layout.lineAt(vertical.offset + view.height - 1)
    const reposition =
      lastLeft !== horizontal.offset || lastBase !== vertical.base || lastLayout !== layout.version
    if (!reposition && start === lastFirst && end === lastEnd) return
    const n = collect(start, end, false)
    let changed = n !== pool.length || lastLayout < 0
    lastFirst = start
    lastEnd = end
    lastLeft = horizontal.offset
    lastBase = vertical.base
    lastLayout = layout.version
    const h = height()
    const kept = Array.from({ length: n }, (_, i) => pool.find(s => s.mark === found.value[i]))
    for (const slot of pool.splice(0))
      if (!kept.includes(slot)) {
        slot.textContent = ''
        spare.push(slot)
      }
    for (const [i, reuse] of kept.entries()) {
      const action = reuse ?? spare.pop() ?? create()
      pool.push(action)
      action.mark = found.value[i]!
      action.position = found.from[i]!
      if (!reuse) changed = true
      if (!reuse || reposition) {
        const line = found.to[i]!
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
    let n = 0
    for (let i = 0; i < found.length; i++) if (!bare[found.value[i]!]) found.to[n++] = found.to[i]!
    layout.fixedBlocks(from, to, found.to.subarray(0, n), height())
  }
  // An edit can open folds before the marks have moved. It reserves everything again below.
  let { text } = model,
    { unfolded } = layout
  layout.refreshFixed = (from, to) => {
    if (text !== model.text) return
    ;({ unfolded } = layout)
    reserve(from, to)
  }
  const load = pause(async signal => {
    const result = await source.places(signal)
    if (signal.aborted) return
    // After a failed request, the places are not known yet.
    dirty = !result
    if (!result) return
    const { lines, positions } = result
    // Only the first dense result needs speculative space to anchor jumps.
    const isFirst = !marks.length && lines.length > 1
    layout.fixedBlocks(0, layout.lineCount, lines, isFirst ? height() : undefined)
    // The server may number its rows anew, and typing in front of a lens moves its mark, so
    // lenses are the same if they are at the same line.
    collect(0, model.text.lines - 1)
    const next = new Uint8Array(lines.length).fill(isFirst ? 0 : 1)
    for (let i = 0, j = 0; i < found.length; i++) {
      while (lines[j]! < found.to[i]!) j++
      if (lines[j] === found.to[i]) next[j] = bare[found.value[i]!]!
    }
    // Lines that stay where they were in the last frame need no other one for their lenses.
    const isPlaced = lastLayout === layout.version
    // Without a frame since the last edit, the places of the buttons are outdated.
    for (const slot of pool)
      slot.mark = lastLayout < 0 ? -1 : lines.indexOf(model.text.lineAt(slot.position))
    ids = result.ids
    bare = next
    // A single file-level lens at offset zero stays above the document.
    pinned = positions.length === 1 && positions[0] === 0
    marks.set(positions, positions)
    lastLayout = -1
    if (isPlaced) draw()
    else view.requestRender()
  })
  const render = view.onRendered(draw)
  const changed = model.subscribe(({ before, after, changes }) => {
    text = after
    if (!changes.length) return
    if (!pinned) marks.apply(changes)
    dirty = true
    resolve()
    if (unfolded !== layout.unfolded) reserve(0, after.lines)
    else if (lastLayout !== layout.version)
      reserve(
        before.lineAt(changes[0]!.from),
        before.lineAt(changes.at(-1)!.to) + 1 + after.lines - before.lines
      )
    unfolded = layout.unfolded
    lastLayout = -1
    load(500)
  })
  const observer = new IntersectionObserver(entries => {
    visible = !!entries[0]?.isIntersecting
    refresh()
  })
  observer.observe(view.dom)
  const cancel = afterPaint(() => {
    if (!dirty) {
      // The view was drawn before anyone asked for lenses.
      lastLayout = layout.version
      load(0)
    }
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
