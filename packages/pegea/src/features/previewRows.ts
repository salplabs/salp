import { TokenRuns, runEnd, runRole } from '../language/tokens'
import type { EditorView } from '../view/editorView'
import type { Language } from '../language/language'
import type { Text } from '../text/text'

/** One scratch row for bounded previews. A contiguous run of whole lines needs
 * a single lookup in the lexer tree. Never keep slices of the last file. */
export class PreviewRows {
  readonly #runs = new TokenRuns()
  #nextFrom = -1
  #nextState = 0
  readonly #part = { from: 0, start: 0, length: 0 }
  str = ''
  tokens = this.#runs
  reset() {
    this.#nextFrom = -1
    this.str = ''
    this.tokens = this.#runs
  }
  read(
    text: Text,
    language: Language,
    line: number,
    width: number,
    view?: EditorView,
    segment = 0
  ) {
    const part = this.#part
    const runs = this.#runs
    const from = text.lineStart(line)
    part.start = view?.segmentStart(line, segment) ?? 0
    part.from = from + part.start
    const live = view?.rows.get(line, segment)
    if (
      live &&
      !live.stale &&
      !live.labels.length &&
      live.from === part.from &&
      live.painted.length
    ) {
      this.str = live.text
      this.tokens = live.painted
      this.#nextFrom = live.from + live.text.length + 1
      this.#nextState = live.nextState
      return
    }
    part.length = text.lineEnd(line) - from
    const to =
      view && segment + 1 < view.layout.rowsOf(line)
        ? view.segmentStart(line, segment + 1)
        : part.length
    const str = (this.str = text.slice(part.from, Math.min(part.from + width, from + to)))
    this.tokens = runs
    runs.reset()
    this.#nextState = language.tokenize(
      str,
      part.from === this.#nextFrom ? this.#nextState : text.stateAt(part.from),
      runs,
      text,
      part
    )
    this.#nextFrom = str.length === part.length ? part.from + str.length + 1 : -1
    runs.finish(str.length)
  }
  /** Resolve the theme once, independently of the number of tokens. */
  palette(ctx: CanvasRenderingContext2D, colors: string[]) {
    for (let i = 0; i < colors.length; i++) {
      ctx.fillStyle = colors[i]!
      ctx.fillRect(i, 0, 1, 1)
    }
    return new Uint32Array(ctx.getImageData(0, 0, colors.length || 1, 1).data.buffer)
  }
  draw(pixels: Uint32Array, base: number, width: number, palette: Uint32Array, tabSize: number) {
    const { str, tokens } = this
    let changed = 0
    let at = 0,
      x = 0
    for (let i = 0; i < tokens.length && x < width; i++) {
      const run = tokens.data[i]!
      const color = palette[runRole(run)]!
      const limit = runEnd(run)
      for (; at < limit && x < width; at++) {
        const c = str.charCodeAt(at)
        // Leave air around quoted keys and values at one pixel per column.
        if (c > 32 && c !== 34 && c !== 39) {
          changed |= pixels[base + x]! ^ color
          pixels[base + x++] = color
        } else {
          const end = c === 9 ? Math.min(width, x + tabSize - (x % tabSize)) : x + 1
          while (x < end) {
            changed |= pixels[base + x]!
            pixels[base + x++] = 0
          }
        }
      }
    }
    while (x < width) {
      changed |= pixels[base + x]!
      pixels[base + x++] = 0
    }
    return changed
  }
}
