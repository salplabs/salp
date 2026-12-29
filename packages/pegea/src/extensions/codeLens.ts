import { MarkSet, MarkBuffer } from '../marks/markSet'
import { mainRange } from '../model/selection'
import type { EditorView } from '../view/editorView'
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
  flow?: { title: string; open(): void }
}
const empty = new Int32Array()
/** Only visible blocks have an element. Their heights live with the line breaks. */
export function codeLens(view: EditorView, source: LensSource) {
  const { model, layout, blockLayer } = view
  const marks = new MarkSet()
  const untrack = model.document.track(marks)
  let found = new MarkBuffer()
  const buttons: HTMLButtonElement[] = []
  const positions: number[] = [],
    ids: number[] = []
  const layer = document.createElement('div')
  layer.setAttribute('aria-hidden', 'true')
  blockLayer.append(layer)
  let dirty = false,
    visible = true,
    used = 0
  const height = () => Math.max(18, view.lineHeight)
  const refresh = () => {
    if (!dirty && visible && used) resolve(90)
  }
  const resolve = pause(async signal => {
    const answer = await source.counts(ids.slice(0, used), signal)
    if (!answer || signal.aborted) return
    for (let i = 0; i < used; i++) {
      const n = answer[i]
      const value = n == null ? '' : source.label(n)
      if (buttons[i]!.textContent !== value) buttons[i]!.textContent = value
    }
  })
  const flow = source.flow
  function button() {
    const b = document.createElement('button')
    b.type = 'button'
    b.tabIndex = -1
    b.className = 'salp-code-block'
    b.style.cssText =
      'font:inherit;font-size:.85em;color:var(--salp-code-faded);border:0;background:none;padding:0;cursor:pointer;white-space:nowrap;'
    layer.append(b)
    return b
  }
  const extra = flow && button()
  if (extra) extra.textContent = flow!.title
  layer.onclick = e => {
    if (e.target === extra) return flow!.open()
    const i = buttons.indexOf(e.target as HTMLButtonElement)
    if (!dirty && i >= 0 && i < used) source.open(positions[i]!, ids[i]!)
  }
  let firstVisible = false,
    lastFirst = -1,
    lastEnd = -1,
    lastLeft = -1,
    lastBase = -1,
    lastLayout = -1,
    lastMarks = -1
  const draw = () => {
    const { vertical, height: screen } = view
    const { text } = model
    let n = 0,
      changed = false
    const left = view.horizontal.offset - view.horizontal.base
    const start = layout.lineAt(vertical.offset),
      end = layout.lineAt(vertical.offset + screen - 1)
    const above = layout.topOf(start) > vertical.offset
    if (
      above === firstVisible &&
      start === lastFirst &&
      end === lastEnd &&
      left === lastLeft &&
      lastBase === view.vertical.base &&
      lastLayout === layout.version &&
      lastMarks === marks.version
    )
      return
    const reposition =
      lastLeft !== left ||
      lastBase !== vertical.base ||
      lastLayout !== layout.version ||
      lastMarks !== marks.version
    firstVisible = above
    lastFirst = start
    lastEnd = end
    lastLeft = left
    lastBase = view.vertical.base
    lastLayout = layout.version
    lastMarks = marks.version
    const h = height()
    found.clear()
    if (marks.length) {
      if (!layout.isFolded) marks.collect(text.lineStart(start), text.lineEnd(end), found)
      else
        for (let line = start; line <= end; line = layout.moveBy(line, 1))
          marks.collect(text.lineStart(line), text.lineEnd(line), found)
    }
    for (let i = 0; i < found.length; i++) {
      const id = found.value[i]!
      const line = text.lineAt(found.from[i]!)
      const y = layout.topOf(line) - vertical.base - h
      if (y + h <= vertical.offset - vertical.base) continue
      // Rotate the pool by one on a line scroll. The other buttons stay in
      // document coordinates, with their existing labels and styles untouched.
      if (!n && used > 1 && id !== ids[0]) {
        if (id === ids[1]) {
          buttons.push(buttons.shift()!)
          ids.push(ids.shift()!)
        } else if (i + 1 < found.length && found.value[i + 1] === ids[0]) {
          if (used === buttons.length && found.length - i > used) {
            buttons.push(button())
            ids.push(-1)
          }
          buttons.unshift(buttons.pop()!)
          ids.unshift(ids.pop()!)
        }
        changed = true
      }
      const b = (buttons[n] ??= button())
      const reused = ids[n] === id && !b.hidden
      if (!reused) {
        changed = true
        b.hidden = false
        b.textContent = ''
        ids[n] = id
      }
      positions[n] = found.from[i]!
      if (!reused || reposition) {
        b.style.transform = 'translate(' + left + 'px,' + y + 'px)'
        b.style.height = h + 'px'
      }
      if (!n && extra) {
        extra.hidden = false
        extra.style.transform = 'translate(' + (left + view.charWidth * 32) + 'px,' + y + 'px)'
        extra.style.height = h + 'px'
      }
      n++
    }
    if (!n && extra) extra.hidden = true
    for (let i = n; i < buttons.length; i++) if (!buttons[i]!.hidden) buttons[i]!.hidden = true
    if (changed || n !== used) {
      used = n
      resolve()
      refresh()
    }
  }
  const render = view.onRendered(draw)
  const reserve = (from: number, to: number) => {
    const { text } = model
    const buffer = found
    buffer.clear()
    marks.collect(
      text.lineStart(from),
      to >= text.lines ? text.length : text.lineStart(to) - 1,
      buffer
    )
    const lines = buffer.to
    let n = 0
    for (let i = 0; i < buffer.length; i++) {
      const line = text.lineAt(buffer.from[i]!)
      if (!n || lines[n - 1] !== line) lines[n++] = line
    }
    layout.fixedBlocks(from, to, lines.subarray(0, n), height())
    if (buffer.length > 1024) found = new MarkBuffer()
  }
  layout.refreshFixed = reserve
  const load = pause(async signal => {
    const result = await source.places(signal)
    if (signal.aborted) return
    dirty = false
    if (result) {
      marks.set(result.positions, result.positions, result.ids)
      layout.fixedBlocks(0, layout.lineCount, result.lines, height())
      view.requestRender()
    }
    refresh()
  })
  const changed = model.subscribe(({ before, after, changes }) => {
    if (!changes.length) return
    dirty = true
    resolve()
    if (before.lines !== after.lines || changes.some(c => c.insert.lines > 1)) {
      lastLayout = -1
      const first = before.lineAt(changes[0]!.from)
      reserve(
        first,
        Math.min(after.lines, before.lineAt(changes.at(-1)!.to) + 1 + after.lines - before.lines)
      )
    }
    load(500)
  })
  const observer = new IntersectionObserver(entries => {
    visible = !!entries[0]?.isIntersecting
    if (visible) refresh()
    else resolve()
  })
  observer.observe(view.dom)
  const cancel = afterPaint(() => {
    if (!dirty) load(0)
    return load
  })
  return {
    refresh,
    show() {
      const { text, selection } = model
      const line = text.lineAt(mainRange(selection).head)
      found.clear()
      marks.collect(text.lineStart(line), text.lineEnd(line), found)
      if (!dirty && found.length) source.open(found.from[0]!, found.value[0]!)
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
      if (layout.isFolded) {
        const folds = layout.foldedLines()
        layout.unfoldAll()
        layout.fixedBlocks(0, layout.lineCount, empty, 0)
        layout.restoreFolds(folds)
      } else layout.fixedBlocks(0, layout.lineCount, empty, 0)
      view.requestRender()
    }
  }
}
