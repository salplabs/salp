import type { Language } from '../language/language'
import { readLine } from '../language/readLine'

/** Writes a line of code in color, outside of any editor. Returns the lexer state behind it. */
export function renderLine(
  parent: HTMLElement,
  line: string,
  language: Language,
  state = 0,
  /** How many brackets are open in front of the line, if they get colors as well. */
  depth?: number
): number {
  return readLine(line, language, state, depth, (part, role) => {
    if (role === 'plain') parent.append(part)
    else {
      const span = document.createElement('span')
      span.className = `pegea-${role}`
      span.textContent = part
      parent.append(span)
    }
  })
}

/** Code in color, for documentation and messages. */
export function renderCode(code: string, language: Language): DocumentFragment {
  const fragment = document.createDocumentFragment()
  const parent = document.createElement('div')
  let state = 0
  code.split('\n').forEach((line, index) => {
    if (index) parent.append('\n')
    state = renderLine(parent, line, language, state)
  })
  fragment.append(...parent.childNodes)
  return fragment
}
