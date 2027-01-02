import { BracketList } from '../text/reading'
import type { Language } from './language'
import {
  BRACKET,
  BRACKET_COLORS,
  BRACKET_UNMATCHED,
  runEnd,
  runRole,
  TOKEN_ROLES,
  TokenRuns
} from './tokens'

let runs = new TokenRuns()
let spare = new TokenRuns()
const brackets = new BracketList()

/** Calls `write` with each part of a line and its role. Returns the lexer state behind the line. */
export function readLine(
  line: string,
  language: Language,
  state: number,
  /** How many brackets are open in front of the line, if they get colors as well. */
  depth: number | undefined,
  write: (part: string, role: (typeof TOKEN_ROLES)[number]) => void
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
    write(line.slice(from, (from = runEnd(run))), TOKEN_ROLES[runRole(run)]!)
  }
  return nextState
}
