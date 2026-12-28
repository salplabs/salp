import type { Language } from '../language/language'
import { BracketList } from '../text/reading'
import {
  BRACKET,
  BRACKET_COLORS,
  BRACKET_UNMATCHED,
  PLAIN,
  runEnd,
  runRole,
  TOKEN_ROLES,
  TokenRuns
} from '../language/tokens'

let runs = new TokenRuns()
let spare = new TokenRuns()
const brackets = new BracketList()

/** Writes a line of code in color, outside of any editor. Returns the lexer state behind it. */
export function renderLine(
  parent: HTMLElement,
  line: string,
  language: Language,
  state = 0,
  /** How many brackets are open in front of the line, if they get colors as well. */
  depth?: number
): number {
  runs.reset()
  const nextState = language.tokenize(line, state, runs)
  runs.finish(line.length)
  if (depth !== undefined && language.findBrackets) {
    brackets.count = 0
    language.findBrackets(line, 0, line.length, state, brackets)
    const { data, count } = brackets
    spare.reset()
    for (let index = 0; index < count; index++) {
      const at = data[index]! >> 1
      const isClosing = data[index]! & 1
      if (isClosing) depth--
      const role = depth < 0 ? BRACKET_UNMATCHED : BRACKET + (depth % BRACKET_COLORS)
      spare.overlay(runs, at, at + 1, role)
      if (!isClosing) depth++
    }
    spare.endOverlay(runs)
    const under = runs
    runs = spare
    spare = under
  }
  let from = 0
  for (let index = 0; index < runs.length; index++) {
    const run = runs.data[index]!
    const part = line.slice(from, (from = runEnd(run)))
    if (runRole(run) === PLAIN) parent.append(part)
    else {
      const span = document.createElement('span')
      span.className = `salp-code-${TOKEN_ROLES[runRole(run)]!}`
      span.textContent = part
      parent.append(span)
    }
  }
  return nextState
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
