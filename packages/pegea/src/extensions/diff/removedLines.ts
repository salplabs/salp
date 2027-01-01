import { part } from '../../view/element'
import { renderLine } from '../../features/staticCode'
import type { Language } from '../../language/language'
import type { Text } from '../../text/text'
import { installStyle } from '../../view/style'

const CSS_TEXT = `
:where(.pegea){
  --pegea-added:light-dark(#16a34a,#4ade80);
  --pegea-modified:light-dark(#2563eb,#60a5fa);
  --pegea-deleted:light-dark(#dc2626,#f87171);
  --pegea-inserted:light-dark(#16a34a1a,#4ade801a);
  --pegea-inserted-text:light-dark(#16a34a42,#4ade8042);
  --pegea-removed:light-dark(#dc26261a,#f871711a);
  --pegea-removed-text:light-dark(#dc262642,#f8717142);
}
.pegea-removed-line{
  position:relative;min-height:1lh;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--pegea-removed)
}
.pegea-removed-marks{position:absolute;inset:0;z-index:-1;color:transparent;user-select:none;-webkit-user-select:none}
.pegea-removed-marks mark{color:inherit;border-radius:2px;background:var(--pegea-removed-text)}
.pegea-removed-more{padding:4px 0;font-family:system-ui,sans-serif;color:var(--pegea-gutter)}
.pegea-change-kind{padding:2px 6px;border-radius:4px;font-size:11px;font-weight:500;background:color-mix(in srgb,currentColor 12%,transparent)}
`

export const installDiffStyle = (): void => installStyle(CSS_TEXT)

/** Lines of another version of the text. */
export class RemovedLines {
  readonly element = document.createElement('div')
  readonly #rows: HTMLElement[] = []

  constructor(
    readonly base: Text,
    readonly from: number,
    readonly to: number,
    language: Language,
    mostLines = Infinity
  ) {
    const end = Math.min(to, from + mostLines)
    let state = base.stateAt(base.lineStart(from))
    for (let line = from; line < end; line++) {
      const row = part('removed-line')
      state = renderLine(row, base.slice(base.lineStart(line), base.lineEnd(line)), language, state)
      this.#rows.push(row)
      this.element.append(row)
    }
    if (end === to) return
    const more = part('removed-more')
    more.textContent = `${to - end} more removed lines`
    this.element.append(more)
  }

  /** Points out parts of the lines, as pairs of positions that count from the first of them. */
  mark(parts: readonly number[]): void {
    for (const marks of this.element.querySelectorAll('.pegea-removed-marks')) marks.remove()
    const { base, from } = this
    const rows = this.#rows
    const start = base.lineStart(from)
    let row = -1
    let shown = 0
    let line = ''
    let lineStart = 0
    let lineEnd = -1
    let marks: HTMLElement | undefined
    for (let index = 0; index < parts.length; index += 2) {
      const position = start + parts[index]!
      if (position > lineEnd) {
        row = base.lineAt(position) - from
        if (row >= rows.length) return
        lineStart = base.lineStart(from + row)
        lineEnd = base.lineEnd(from + row)
        line = base.slice(lineStart, lineEnd)
        shown = 0
        marks = part('removed-marks')
        marks.setAttribute('aria-hidden', 'true')
        rows[row]!.style.isolation = 'isolate'
        rows[row]!.append(marks)
      }
      const at = position - lineStart
      const end = Math.min(start + parts[index + 1]!, lineEnd) - lineStart
      const mark = document.createElement('mark')
      mark.textContent = line.slice(at, end)
      marks!.append(line.slice(shown, at), mark)
      shown = end
    }
  }
}
