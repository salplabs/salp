import { TokenRuns, runEnd, runRole } from '../language/tokens'
import type { EditorView } from '../view/editorView'

export const width = 80
/** One pixel per column and two per visual row. Keep only the moving window. */
export function minimap(view: EditorView, canvas: HTMLCanvasElement, colors: string[]) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const runs = new TokenRuns()
  const part = { start: 0, length: 0, from: 0 }
  let first = -Infinity,
    version = -1,
    layoutVersion = -1
  let language = view.model.language
  let changed = -1
  let image: ImageData
  let pixels: Uint32Array
  let palette: Uint32Array
  const stop = view.model.subscribe(({ before, after, changes }) => {
    if (
      !changes.length ||
      version !== view.model.document.version - 1 ||
      changes.length !== 1 ||
      changed >= 0
    )
      return
    const { from, to, insert } = changes[0]!
    const line = before.lineAt(from)
    if (insert.lines !== 1 || before.lineAt(to) !== line || view.layout.rowsOf(line) > 1) return
    if (
      line + 1 < before.lines &&
      before.stateAt(before.lineStart(line + 1)) !== after.stateAt(after.lineStart(line + 1))
    )
      return
    version++
    changed = line
  })
  function render(top: number, reset: boolean) {
    const { layout, model, lineHeight } = view
    const { text } = model
    const count = Math.floor(canvas.height / 2)
    const shift = top - first
    const redraw =
      reset ||
      version !== model.document.version ||
      layoutVersion !== layout.version ||
      language !== model.language ||
      Math.abs(shift) >= count
    if (!redraw && !shift && changed < 0) return
    if (reset || !image) {
      for (let i = 0; i < colors.length && i < width; i++) {
        ctx.fillStyle = colors[i]!
        ctx.fillRect(i, 0, 1, 1)
      }
      palette = new Uint32Array(ctx.getImageData(0, 0, width, 1).data.buffer)
      image = ctx.createImageData(width, canvas.height)
      pixels = new Uint32Array(image.data.buffer)
    }
    first = top
    version = model.document.version
    layoutVersion = layout.version
    language = model.language
    let start = 0,
      end = count
    if (!redraw && changed >= 0 && !shift) {
      start = Math.floor(layout.topOf(changed) / lineHeight) - top
      changed = -1
      if (start < 0 || start >= count) return
      end = start + 1
    } else if (!redraw && changed < 0) {
      ctx.drawImage(canvas, 0, -shift * 2)
      if (shift > 0) start = count - shift
      else end = -shift
    }
    changed = -1
    pixels.fill(0, start * 2 * width, end * 2 * width)
    const tab = view.tabSize
    for (let row = start; row < end; row++) {
      const y = (top + row) * lineHeight
      if (y >= layout.height) break
      const line = layout.lineAt(y)
      const segment = Math.floor((y - layout.topOf(line)) / lineHeight)
      if (segment < 0 || segment >= layout.rowsOf(line)) continue
      const from = text.lineStart(line)
      part.length = text.lineEnd(line) - from
      part.start = view.segmentStart(line, segment)
      part.from = from + part.start
      if (part.start >= part.length) continue
      const str = text.slice(
        part.from,
        Math.min(
          part.from + width,
          from +
            (segment + 1 < layout.rowsOf(line) ? view.segmentStart(line, segment + 1) : part.length)
        )
      )
      runs.reset()
      language.tokenize(str, text.stateAt(part.from), runs, text, part)
      runs.finish(str.length)
      let at = 0,
        x = 0
      for (let i = 0; i < runs.length && x < width; i++) {
        const run = runs.data[i]!
        const color = palette[runRole(run)]!
        const base = row * 2 * width
        let left = x
        for (; at < runEnd(run) && x < width; at++) {
          const c = str.charCodeAt(at)
          if (c <= 32) {
            if (x > left) pixels.fill(color, base + left, base + Math.min(width, x))
            x += c === 9 ? tab - (x % tab) : 1
            left = x
          } else x++
        }
        if (x > left) pixels.fill(color, base + left, base + Math.min(width, x))
      }
    }
    ctx.putImageData(image, 0, 0, 0, start * 2, width, (end - start) * 2)
  }
  return { render, stop }
}
