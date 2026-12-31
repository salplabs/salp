import { PreviewRows } from '../features/previewRows'
import type { Update } from '../model/document'
import type { EditorView } from '../view/editorView'

export const width = 80
/** A pixel is a column. CSS stretches each scan line over two screen pixels.
 * The backing store is also the scroll buffer. Never read a frame back from the GPU. */
export function minimap(view: EditorView, canvas: HTMLCanvasElement, colors: string[]) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  canvas.style.cssText =
    'image-rendering:pixelated;opacity:.8;mask:repeating-linear-gradient(#000 0 1px,#0002 1px 2px)'
  const { layout } = view
  let { model } = view
  const preview = new PreviewRows()
  let first = 0,
    geometry = -1,
    rows = 0
  let image: ImageData, pixels: Uint32Array, palette: Uint32Array
  let dirty = new Uint8Array(0)
  let language = model.language
  let moved = false

  // Keep the clean suffix on Enter and Backspace. If a delimiter changes the
  // lexer state, stop invalidating as soon as the two states meet again.
  const updated = ({ before, after, changes }: Update) => {
    if (!changes.length) return
    const delta = after.lines - before.lines
    const simple =
      !view.wrapColumns && !layout.isFolded && !layout.blocks.length && !layout.refreshFixed
    if (geometry !== layout.version && (!simple || layout.version !== geometry + 1)) return
    geometry = layout.version
    for (let i = 0; i < changes.length; i++) {
      const { from, to, insert } = changes[i]!
      const line = before.lineAt(from)
      const oldEnd = before.lineAt(to) + 1
      const end = line + insert.lines
      if (end - oldEnd !== delta || (delta && !simple)) {
        geometry = -1
        return
      }
      const startRow = Math.max(0, Math.floor(layout.topOf(line) / view.lineHeight) - first)
      if (startRow >= rows) break
      if (delta) {
        if (oldEnd <= first) first += delta
        else shift(oldEnd - first, delta)
      }
      let last = end
      if (last < after.lines) {
        last = Math.max(last, layout.lineAt(first * view.lineHeight))
        while (
          last < after.lines &&
          layout.topOf(last) < (first + rows) * view.lineHeight &&
          before.stateAt(before.lineStart(last - delta)) !== after.stateAt(after.lineStart(last))
        )
          last = layout.moveBy(last, 1)
      }
      // Rows below the last line are empty and stay so. What moved up from there, `shift` knows.
      const until = Math.ceil(layout.topOf(last) / view.lineHeight) - first
      if (until > startRow) dirty.fill(1, startRow, until)
    }
  }
  let forget = model.subscribe(updated)
  function shift(at: number, by: number) {
    const from = Math.max(0, at, -by)
    pixels.copyWithin((from + by) * width, from * width)
    dirty.copyWithin(from + by, from)
    if (by > 0) dirty.fill(1, from, from + by)
    else dirty.fill(1, Math.max(0, rows + by))
    moved = true
  }
  function render(top: number, reset: boolean) {
    // The view shows another document, in the same pixels.
    if (model !== view.model) {
      forget()
      model = view.model
      forget = model.subscribe(updated)
      geometry = -1
    }
    const { text } = model
    const { lineHeight, tabSize } = view
    if (reset) {
      rows = canvas.height = Math.max(1, view.height >> 1)
      canvas.style.height = 2 * rows + 'px'
      palette = preview.palette(ctx, colors)
      image = ctx.createImageData(width, rows)
      pixels = new Uint32Array(image.data.buffer)
      dirty = new Uint8Array(rows)
    }
    if (
      reset ||
      geometry !== layout.version ||
      language !== model.language ||
      Math.abs(top - first) >= rows
    )
      dirty.fill(1)
    else if (first !== top) shift(0, first - top)
    first = top
    geometry = layout.version
    language = model.language
    const start = moved ? 0 : dirty.indexOf(1)
    if (start < 0) return
    const end = moved ? rows : dirty.lastIndexOf(1) + 1
    let changed = Number(moved || reset)
    moved = false
    for (let row = dirty.indexOf(1, start); row >= 0; row = dirty.indexOf(1, row + 1)) {
      const base = row * width
      const y = (top + row) * lineHeight

      const line = layout.lineAt(y)
      const segment = Math.floor((y - layout.topOf(line)) / lineHeight)
      if (segment < 0 || segment >= layout.rowsOf(line)) {
        pixels.fill(0, base, base + width)
        changed = 1
        continue
      }
      preview.read(text, language, line, width, view, segment)
      changed |= preview.draw(pixels, base, width, palette, tabSize)
    }
    preview.reset()
    dirty.fill(0)
    if (changed) ctx.putImageData(image, 0, 0, 0, start, width, end - start)
  }
  return { render, stop: () => forget() }
}
