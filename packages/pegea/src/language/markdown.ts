import type { Replacement, SelectionRange } from '../model/selection'
import { rangeFrom, rangeTo } from '../model/selection'
import type { Text } from '../text/text'
import type { Language } from './language'
import {
  COMMENT,
  CONSTANT,
  FUNCTION,
  KEYWORD,
  META,
  NUMBER,
  OPERATOR,
  PROPERTY,
  STRING,
  TYPE,
  type TokenRuns
} from './tokens'
import { endOfSpace, isDigit } from './words'

// Character classes for the line-crossing state machine.
const OTHER = 0
const SPACE = 1
const NEWLINE = 2
const TICK = 3
const TILDE = 4
const LT = 5
const BANG = 6
const DASH = 7
const GT = 8
const CLASSES = 9

const charClass = new Uint8Array(128)
charClass[32] = charClass[9] = SPACE
charClass[10] = NEWLINE
charClass[96] = TICK
charClass[126] = TILDE
charClass[60] = LT
charClass[33] = BANG
charClass[45] = DASH
charClass[62] = GT

// Line-crossing states: prose, fenced code blocks (``` / ~~~), and HTML comments (<!-- -->).
const LINE_START = 0
const TICK_1 = 1
const TICK_2 = 2
const TILDE_1 = 3
const TILDE_2 = 4
const PROSE = 5
const FENCE_TICK_OPEN = 6
const FENCE_TICK_START = 7
const FENCE_TICK_1 = 8
const FENCE_TICK_2 = 9
const FENCE_TICK_BODY = 10
const FENCE_TICK_CLOSE = 11
const FENCE_TILDE_OPEN = 12
const FENCE_TILDE_START = 13
const FENCE_TILDE_1 = 14
const FENCE_TILDE_2 = 15
const FENCE_TILDE_BODY = 16
const FENCE_TILDE_CLOSE = 17
const COMMENT_LT = 18
const COMMENT_BANG = 19
const COMMENT_DASH1 = 20
const IN_COMMENT = 21
const COMMENT_END1 = 22
const COMMENT_END2 = 23
const STATE_COUNT = 24

function nextState(state: number, cls: number): number {
  switch (state) {
    case LINE_START:
      if (cls === SPACE) return LINE_START
      if (cls === NEWLINE) return LINE_START
      if (cls === TICK) return TICK_1
      if (cls === TILDE) return TILDE_1
      if (cls === LT) return COMMENT_LT
      return PROSE
    case TICK_1:
      if (cls === TICK) return TICK_2
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case TICK_2:
      if (cls === TICK) return FENCE_TICK_OPEN
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case TILDE_1:
      if (cls === TILDE) return TILDE_2
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case TILDE_2:
      if (cls === TILDE) return FENCE_TILDE_OPEN
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case PROSE:
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case FENCE_TICK_OPEN:
      return cls === NEWLINE ? FENCE_TICK_START : FENCE_TICK_OPEN
    case FENCE_TICK_START:
      if (cls === SPACE || cls === NEWLINE) return FENCE_TICK_START
      if (cls === TICK) return FENCE_TICK_1
      return FENCE_TICK_BODY
    case FENCE_TICK_1:
      if (cls === TICK) return FENCE_TICK_2
      return cls === NEWLINE ? FENCE_TICK_START : FENCE_TICK_BODY
    case FENCE_TICK_2:
      if (cls === TICK) return FENCE_TICK_CLOSE
      return cls === NEWLINE ? FENCE_TICK_START : FENCE_TICK_BODY
    case FENCE_TICK_CLOSE:
      if (cls === TICK || cls === SPACE) return FENCE_TICK_CLOSE
      return cls === NEWLINE ? LINE_START : FENCE_TICK_BODY
    case FENCE_TICK_BODY:
      return cls === NEWLINE ? FENCE_TICK_START : FENCE_TICK_BODY
    case FENCE_TILDE_OPEN:
      return cls === NEWLINE ? FENCE_TILDE_START : FENCE_TILDE_OPEN
    case FENCE_TILDE_START:
      if (cls === SPACE || cls === NEWLINE) return FENCE_TILDE_START
      if (cls === TILDE) return FENCE_TILDE_1
      return FENCE_TILDE_BODY
    case FENCE_TILDE_1:
      if (cls === TILDE) return FENCE_TILDE_2
      return cls === NEWLINE ? FENCE_TILDE_START : FENCE_TILDE_BODY
    case FENCE_TILDE_2:
      if (cls === TILDE) return FENCE_TILDE_CLOSE
      return cls === NEWLINE ? FENCE_TILDE_START : FENCE_TILDE_BODY
    case FENCE_TILDE_CLOSE:
      if (cls === TILDE || cls === SPACE) return FENCE_TILDE_CLOSE
      return cls === NEWLINE ? LINE_START : FENCE_TILDE_BODY
    case FENCE_TILDE_BODY:
      return cls === NEWLINE ? FENCE_TILDE_START : FENCE_TILDE_BODY
    case COMMENT_LT:
      if (cls === BANG) return COMMENT_BANG
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case COMMENT_BANG:
      if (cls === DASH) return COMMENT_DASH1
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case COMMENT_DASH1:
      if (cls === DASH) return IN_COMMENT
      if (cls === NEWLINE) return LINE_START
      if (cls === LT) return COMMENT_LT
      return PROSE
    case IN_COMMENT:
      return cls === DASH ? COMMENT_END1 : IN_COMMENT
    case COMMENT_END1:
      if (cls === DASH) return COMMENT_END2
      return IN_COMMENT
    case COMMENT_END2:
      if (cls === GT) return PROSE
      if (cls === DASH) return COMMENT_END2
      return IN_COMMENT
    default:
      return LINE_START
  }
}

const transitions = new Uint8Array(STATE_COUNT * CLASSES)
for (let state = 0; state < STATE_COUNT; state++)
  for (let cls = 0; cls < CLASSES; cls++) transitions[state * CLASSES + cls] = nextState(state, cls)

function advance(text: string, from: number, to: number, state: number): number {
  for (let at = from; at < to; at++) {
    const code = text.charCodeAt(at)
    state = transitions[state * CLASSES + (code < 128 ? charClass[code]! : OTHER)]!
  }
  return state
}

function isInFence(state: number): boolean {
  return (
    (state >= FENCE_TICK_OPEN && state <= FENCE_TICK_CLOSE) ||
    (state >= FENCE_TILDE_OPEN && state <= FENCE_TILDE_CLOSE)
  )
}

function isFenceBody(state: number): boolean {
  return (
    (state >= FENCE_TICK_START && state <= FENCE_TICK_CLOSE) ||
    (state >= FENCE_TILDE_START && state <= FENCE_TILDE_CLOSE)
  )
}

function isFenceStart(text: string, at: number, fence: number): number {
  let end = at
  while (end < text.length && text.charCodeAt(end) === fence) end++
  return end - at >= 3 ? end : -1
}

function isThematicBreak(text: string, at: number): boolean {
  const marker = text.charCodeAt(at)
  if (marker !== 45 && marker !== 42 && marker !== 95) return false
  let count = 0
  for (let index = at; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === marker) count++
    else if (code !== 32 && code !== 9) return false
  }
  return count >= 3
}

function tokenizeInline(text: string, from: number, runs: TokenRuns): void {
  const { length } = text
  let at = from
  while (at < length) {
    const code = text.charCodeAt(at)
    if (code === 92 && at + 1 < length) {
      at += 2
      continue
    }
    // HTML comment on a single line.
    if (code === 60 && text.startsWith('<!--', at)) {
      const close = text.indexOf('-->', at + 4)
      const end = close < 0 ? length : close + 3
      runs.add(at, end, COMMENT)
      at = end
      continue
    }
    // Autolink (`<https://...>`) or inline HTML tag (`<tag>`).
    if (code === 60) {
      const close = text.indexOf('>', at + 1)
      if (close > at + 1) {
        const inner = text.slice(at + 1, close)
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]*$/.test(inner)) {
          runs.add(at, close + 1, NUMBER)
          at = close + 1
          continue
        }
        if (/^\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?$/.test(inner)) {
          runs.add(at, close + 1, TYPE)
          at = close + 1
          continue
        }
      }
      at++
      continue
    }
    // Inline code span: `...` or ``...``.
    if (code === 96) {
      let ticks = at
      while (ticks < length && text.charCodeAt(ticks) === 96) ticks++
      const count = ticks - at
      const needle = '`'.repeat(count)
      let search = ticks
      let close = -1
      while (search < length) {
        const found = text.indexOf(needle, search)
        if (found < 0) break
        const after = found + count
        if (
          text.charCodeAt(found - 1) !== 96 &&
          (after >= length || text.charCodeAt(after) !== 96)
        ) {
          close = after
          break
        }
        search = found + 1
      }
      if (close > 0) {
        runs.add(at, close, STRING)
        at = close
        continue
      }
      at = ticks
      continue
    }
    // Image or link: `![alt](url)` or `[label](url)` or `[label][ref]`.
    if (code === 91 || (code === 33 && text.charCodeAt(at + 1) === 91)) {
      const isImage = code === 33
      const openBracket = isImage ? at + 1 : at
      const closeBracket = text.indexOf(']', openBracket + 1)
      if (closeBracket > openBracket) {
        const next = text.charCodeAt(closeBracket + 1)
        if (next === 40) {
          const closeParen = text.indexOf(')', closeBracket + 2)
          if (closeParen > closeBracket + 1) {
            if (isImage) runs.add(at, at + 1, OPERATOR)
            runs.add(openBracket + 1, closeBracket, FUNCTION)
            runs.add(closeBracket + 2, closeParen, NUMBER)
            at = closeParen + 1
            continue
          }
        } else if (next === 91) {
          const closeRef = text.indexOf(']', closeBracket + 2)
          if (closeRef > closeBracket + 1) {
            if (isImage) runs.add(at, at + 1, OPERATOR)
            runs.add(openBracket + 1, closeBracket, FUNCTION)
            runs.add(closeBracket + 2, closeRef, TYPE)
            at = closeRef + 1
            continue
          }
        }
      }
      at++
      continue
    }
    // Strikethrough: `~~text~~`.
    if (code === 126 && text.charCodeAt(at + 1) === 126) {
      const close = text.indexOf('~~', at + 2)
      if (close > at + 2) {
        runs.add(at, close + 2, COMMENT)
        at = close + 2
        continue
      }
      at += 2
      continue
    }
    // Bold (`**...**`, `__...__`) and italic (`*...*`, `_..._`).
    if (code === 42 || code === 95) {
      const double = text.charCodeAt(at + 1) === code
      const delim = double ? (code === 42 ? '**' : '__') : code === 42 ? '*' : '_'
      const bodyStart = at + delim.length
      if (bodyStart < length && text.charCodeAt(bodyStart) !== 32) {
        const close = text.indexOf(delim, bodyStart)
        if (close > bodyStart && text.charCodeAt(close - 1) !== 32) {
          runs.add(at, close + delim.length, double ? PROPERTY : TYPE)
          at = close + delim.length
          continue
        }
      }
      at += delim.length
      continue
    }
    at++
  }
}

function tokenize(text: string, state: number, runs: TokenRuns): number {
  const { length } = text
  const endState = transitions[advance(text, 0, length, state) * CLASSES + NEWLINE]!
  if (!length) return endState

  // Inside a multi-line HTML comment.
  if (state >= IN_COMMENT && state <= COMMENT_END2) {
    let close = -1
    if (state === COMMENT_END2 && text.charCodeAt(0) === 62) close = 1
    else if (state === COMMENT_END1 && text.startsWith('->')) close = 2
    else {
      const found = text.indexOf('-->')
      if (found >= 0) close = found + 3
    }
    if (close < 0) {
      runs.add(0, length, COMMENT)
      return endState
    }
    runs.add(0, close, COMMENT)
    tokenizeInline(text, close, runs)
    return endState
  }

  // Inside a fenced code block.
  if (isFenceBody(state)) {
    const isTick = state <= FENCE_TICK_CLOSE
    const fence = isTick ? 96 : 126
    const start =
      state === FENCE_TICK_START || state === FENCE_TILDE_START ? endOfSpace(text, 0) : 0
    const fenceEnd =
      state === FENCE_TICK_START || state === FENCE_TILDE_START
        ? isFenceStart(text, start, fence)
        : -1
    if (fenceEnd > 0 && endOfSpace(text, fenceEnd) === length) {
      runs.add(start, fenceEnd, META)
      return endState
    }
    runs.add(0, length, STRING)
    return endState
  }

  // Remainder of an opening fence line.
  if (state === FENCE_TICK_OPEN || state === FENCE_TILDE_OPEN) {
    runs.add(0, length, TYPE)
    return endState
  }

  let at = state === LINE_START ? endOfSpace(text, 0) : 0
  if (state === LINE_START && at < length) {
    // Opening fenced code block: ```lang or ~~~lang.
    const first = text.charCodeAt(at)
    if (first === 96 || first === 126) {
      const fenceEnd = isFenceStart(text, at, first)
      if (fenceEnd > 0) {
        runs.add(at, fenceEnd, META)
        const infoStart = endOfSpace(text, fenceEnd)
        if (infoStart < length) runs.add(infoStart, length, TYPE)
        return endState
      }
    }

    // Blockquote prefix: `> > ...`.
    while (at < length && text.charCodeAt(at) === 62) {
      runs.add(at, at + 1, OPERATOR)
      at = endOfSpace(text, at + 1)
    }

    if (at >= length) return endState

    // ATX heading: `#`..`######` followed by space or end of line.
    if (text.charCodeAt(at) === 35) {
      let hashes = at
      while (hashes < length && hashes - at < 6 && text.charCodeAt(hashes) === 35) hashes++
      if (hashes === length || text.charCodeAt(hashes) === 32 || text.charCodeAt(hashes) === 9) {
        runs.add(at, hashes, META)
        if (hashes < length) runs.add(hashes, length, KEYWORD)
        return endState
      }
    }

    // Thematic break: `---`, `***`, `___`.
    if (isThematicBreak(text, at)) {
      runs.add(at, length, META)
      return endState
    }

    // Unordered list marker: `- `, `* `, `+ `.
    const ch = text.charCodeAt(at)
    if (
      (ch === 45 || ch === 42 || ch === 43) &&
      (at + 1 === length || text.charCodeAt(at + 1) === 32 || text.charCodeAt(at + 1) === 9)
    ) {
      runs.add(at, at + 1, OPERATOR)
      at = endOfSpace(text, at + 1)
      // Task checkbox: `[ ]` or `[x]`.
      if (
        at + 3 <= length &&
        text.charCodeAt(at) === 91 &&
        text.charCodeAt(at + 2) === 93 &&
        (text.charCodeAt(at + 1) === 32 ||
          text.charCodeAt(at + 1) === 120 ||
          text.charCodeAt(at + 1) === 88) &&
        (at + 3 === length || text.charCodeAt(at + 3) === 32 || text.charCodeAt(at + 3) === 9)
      ) {
        runs.add(at, at + 3, text.charCodeAt(at + 1) === 32 ? META : CONSTANT)
        at += 3
      }
    } else if (isDigit(ch)) {
      // Ordered list marker: `1. ` or `1) `.
      let digits = at
      while (digits < length && isDigit(text.charCodeAt(digits))) digits++
      const sep = text.charCodeAt(digits)
      if (
        (sep === 46 || sep === 41) &&
        (digits + 1 === length ||
          text.charCodeAt(digits + 1) === 32 ||
          text.charCodeAt(digits + 1) === 9)
      ) {
        runs.add(at, digits + 1, NUMBER)
        at = endOfSpace(text, digits + 1)
      }
    }
  }

  tokenizeInline(text, at, runs)
  return endState
}

const TASK_LIST = /^([ \t]*)(?:([-*+])|(\d+)([.)]))([ \t]+)\[[ xX]\]([ \t]+)(.*)$/
const UNORDERED_LIST = /^([ \t]*[-*+][ \t]+)(.*)$/
const ORDERED_LIST = /^([ \t]*)(\d+)([.)][ \t]+)(.*)$/
const BLOCKQUOTE = /^([ \t]*(?:>[ \t]?)+)(.*)$/

function newline(
  text: Text,
  range: SelectionRange,
  _unit: string,
  isSmart: boolean
): Replacement | null {
  if (!isSmart) return null
  const from = rangeFrom(range)
  const to = rangeTo(range)
  if (isInFence(text.stateAt(from))) return null
  const line = text.line(text.lineAt(from))
  if (from - line.from > 2000) return null
  const before = text.slice(line.from, from)
  const isAtLineEnd = to === line.to

  const task = TASK_LIST.exec(before)
  if (task) {
    const [, indent, bullet, num, punct, gap, afterBox, body] = task
    if (!body && isAtLineEnd) return { from: line.from, to, insert: '' }
    const marker = bullet ?? `${Number(num) + 1}${punct}`
    return { from, to, insert: `\n${indent}${marker}${gap}[ ]${afterBox}` }
  }

  const unordered = UNORDERED_LIST.exec(before)
  if (unordered) {
    const [, prefix, body] = unordered
    if (!body && isAtLineEnd) return { from: line.from, to, insert: '' }
    return { from, to, insert: `\n${prefix}` }
  }

  const ordered = ORDERED_LIST.exec(before)
  if (ordered) {
    const [, indent, num, sep, body] = ordered
    if (!body && isAtLineEnd) return { from: line.from, to, insert: '' }
    return { from, to, insert: `\n${indent}${Number(num) + 1}${sep}` }
  }

  const quote = BLOCKQUOTE.exec(before)
  if (quote) {
    const [, prefix, body] = quote
    if (!body && isAtLineEnd) return { from: line.from, to, insert: '' }
    const next = prefix!.endsWith(' ') || prefix!.endsWith('\t') ? prefix : `${prefix} `
    return { from, to, insert: `\n${next}` }
  }

  return null
}

export const markdown: Language = {
  stateCount: STATE_COUNT,
  name: 'Markdown',
  blockComment: ['<!--', '-->'],
  pairs: '()[]{}""``',
  advance,
  newline,
  tokenize
}
