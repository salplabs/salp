import { renderLine } from '../../features/staticCode'
import type { Language } from '../../language/language'
import type { Text } from '../../text/text'
import { installStyle } from '../../view/style'

const CSS_TEXT = `
:where(.salp-code){
  --salp-code-added:light-dark(#16a34a,#4ade80);
  --salp-code-modified:light-dark(#2563eb,#60a5fa);
  --salp-code-deleted:light-dark(#dc2626,#f87171);
  --salp-code-inserted:light-dark(#16a34a1a,#4ade801a);
  --salp-code-inserted-text:light-dark(#16a34a42,#4ade8042);
  --salp-code-removed:light-dark(#dc26261a,#f871711a);
  --salp-code-removed-text:light-dark(#dc262642,#f8717142);
}
.salp-code-removed-line{
  position:relative;min-height:1lh;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--salp-code-removed)
}
.salp-code-removed-marks{position:absolute;inset:0;z-index:-1;color:transparent;user-select:none;-webkit-user-select:none}
.salp-code-removed-marks mark{color:inherit;border-radius:2px;background:var(--salp-code-removed-text)}
.salp-code-minus .salp-code-removed-line::before{
  content:'−';position:absolute;left:calc(4px - var(--gutter));color:var(--salp-code-deleted);user-select:none;-webkit-user-select:none
}
.salp-code-removed-more{padding:4px 0;font-family:system-ui,sans-serif;color:var(--salp-code-gutter)}
.salp-code-change{padding:6px 8px 0 0}
.salp-code-change-card{overflow:hidden;border:1px solid var(--salp-code-guide-active);border-radius:8px;background:var(--salp-code-background)}
.salp-code-change-header{
  display:flex;align-items:center;gap:8px;min-height:36px;padding:0 6px 0 10px;
  font:12px/16px system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--salp-code-punctuation);user-select:none;-webkit-user-select:none
}
.salp-code-change-kind{padding:2px 6px;border-radius:4px;font-size:11px;font-weight:500;color:var(--kind);background:color-mix(in srgb,var(--kind) 12%,transparent)}
.salp-code-change-actions{display:flex;gap:2px;margin-left:auto}
.salp-code-change-actions button{
  display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:none;color:inherit;cursor:pointer
}
.salp-code-change-actions button:hover:not(:disabled){background:var(--salp-code-same-text)}
.salp-code-change-actions button:focus-visible{outline:2px solid var(--salp-code-link);outline-offset:-2px}
.salp-code-change-actions button:disabled{opacity:.55;cursor:default}
.salp-code-divider{
  display:block;width:100%;padding:4px 24px;border:0;border-block:1px solid var(--salp-code-guide);background:var(--salp-code-active-line);
  color:var(--salp-code-gutter);font:11px/16px system-ui,sans-serif;text-align:left;cursor:pointer
}
.salp-code-divider:hover{color:var(--salp-code-name)}
.salp-code-comment-form{padding:6px 16px 6px 0}
.salp-code-comment-form textarea{
  box-sizing:border-box;width:100%;max-width:640px;padding:8px 10px;border:1px solid var(--salp-code-guide-active);border-radius:8px;
  background:var(--salp-code-background);color:var(--salp-code-name);font:12px/18px system-ui,sans-serif;outline:none;resize:vertical
}
@media (pointer:coarse){.salp-code-change-actions button{width:36px;height:36px}}
`

export const installDiffStyle = (): void => installStyle(CSS_TEXT)

/** Lines of another version of the text. */
export class RemovedLines {
  readonly element = document.createElement('div')
  private readonly rows: HTMLElement[] = []

  constructor(
    private readonly base: Text,
    readonly from: number,
    readonly to: number,
    language: Language,
    mostLines = Infinity
  ) {
    const end = Math.min(to, from + mostLines)
    let state = base.stateAt(base.lineStart(from))
    for (let line = from; line < end; line++) {
      const row = document.createElement('div')
      row.className = 'salp-code-removed-line'
      state = renderLine(row, base.slice(base.lineStart(line), base.lineEnd(line)), language, state)
      this.rows.push(row)
      this.element.append(row)
    }
    if (end === to) return
    const more = document.createElement('div')
    more.className = 'salp-code-removed-more'
    more.textContent = `${to - end} more removed lines`
    this.element.append(more)
  }

  /** Points out parts of the lines, as pairs of positions that count from the first of them. */
  mark(parts: readonly number[]): void {
    for (const marks of this.element.querySelectorAll('.salp-code-removed-marks')) marks.remove()
    const { base, from, rows } = this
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
        marks = document.createElement('div')
        marks.className = 'salp-code-removed-marks'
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
