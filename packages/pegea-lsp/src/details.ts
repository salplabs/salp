import { changesTo, type Change, type Text } from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Problem } from './diagnostics'
import type { HoverHost } from './hover'
const SEVERITIES = ['error', 'warning', 'info', 'hint']
/** A cross or an exclamation mark in a circle, a triangle, and a dot in a circle. */
const CIRCLE = 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z'
const ICONS = [
  `${CIRCLE}M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4`,
  'M8 2 1.6 13.5h12.8ZM8 6.5v3.2M8 11.6v.1',
  `${CIRCLE}M8 7.4v3.8M8 4.8v.1`,
  `${CIRCLE}M8 7.4v3.8M8 4.8v.1`
]

/** A button below a problem. */
export interface ProblemAction {
  readonly label: string
  run(): void
}

/** @internal */
export function renderProblem(
  host: HoverHost,
  hide: () => void,
  { from, to, diagnostic }: Problem
): HTMLElement {
  const actions: ProblemAction[] = []
  if (host.quickFix && host.confirmed?.(from, to))
    actions.push({
      label: 'Quick fix',
      run() {
        hide()
        host.quickFix!(from, to)
      }
    })
  return problemElement(diagnostic, actions, host)
}

/** What is wrong, and what can be done about it. */
export function problemElement(
  diagnostic: Omit<lsp.Diagnostic, 'range'>,
  actions: readonly ProblemAction[],
  host: Pick<HoverHost, 'openPage'> & Partial<Pick<HoverHost, 'openLocations'>>
): HTMLElement {
  const { message, severity = 1, source, code, codeDescription, relatedInformation } = diagnostic
  const element = document.createElement('div')
  element.className = 'salp-popup-problem'
  const add = (tag: string, text: string, className = '') => {
    const part = document.createElement(tag)
    part.textContent = text
    part.className = className
    element.append(part)
    return part
  }
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.setAttribute('viewBox', '0 0 16 16')
  icon.setAttribute('aria-label', SEVERITIES[severity - 1]!)
  icon.innerHTML = `<path d="${ICONS[severity - 1]!}"/>`
  icon.style.color = `var(--salp-code-${SEVERITIES[severity - 1]!})`
  element.append(icon)
  addWithCode(
    add('p', ''),
    typeof message === 'string' ? message : (message as { value: string }).value
  )
  const { help } = (diagnostic.data ?? {}) as { help?: unknown }
  if (typeof help === 'string' && help.trim()) addWithCode(add('p', '', 'salp-popup-help'), help)
  for (const { location, message: text } of relatedInformation ?? []) {
    const { uri, range } = location
    const name = decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1))
    const line = add('p', '')
    const button = document.createElement('button')
    button.textContent = `${name}:${range.start.line + 1}:${range.start.character + 1}`
    button.onclick = () => host.openLocations?.([location])
    line.append(button, ` ${text}`)
  }
  const footer = add('div', '', 'salp-popup-footer')
  const addButton = ({ label, run }: ProblemAction) => {
    const button = document.createElement('button')
    button.textContent = label
    button.onclick = run
    footer.append(button)
  }
  actions.forEach(addButton)
  const href = codeDescription?.href
  if (href && /^https?:/i.test(href))
    addButton({ label: 'Documentation', run: () => host.openPage(href) })
  // The name of a rule starts with where it comes from, a number does not.
  const isRule = typeof code === 'string' && code.includes('/')
  const origin = isRule ? code : [source, code].filter(part => part !== undefined).join(' ')
  if (origin) {
    const name = document.createElement('span')
    name.className = 'salp-popup-source'
    name.textContent = origin
    footer.append(name)
  }
  if (!footer.childNodes.length) footer.remove()
  return element
}

/** Shows what is between backticks as code. */
function addWithCode(element: HTMLElement, text: string): void {
  text.split(/`([^`\n]+)`/).forEach((part, index) => {
    if (index % 2) {
      const code = document.createElement('code')
      code.textContent = part
      element.append(code)
    } else if (part) element.append(part)
  })
}

/**
 * Formatters usually answer with all of the text. Mostly the white space between words is different,
 * and changing no more than that keeps carets, folds, breakpoints and problems where they are.
 */
export function whitespaceChanges(text: Text, change: Change): Change[] {
  const { from, to } = change
  const before = text.slice(from, to)
  const after = change.insert.toString()
  const changes: Change[] = []
  let beforeEnd = 0
  let afterEnd = 0
  for (;;) {
    const beforeStart = skipWhitespace(before, beforeEnd)
    const afterStart = skipWhitespace(after, afterEnd)
    const isDone = beforeStart === before.length
    if (
      isDone !== (afterStart === after.length) ||
      (!isDone && before.charCodeAt(beforeStart) !== after.charCodeAt(afterStart))
    )
      // Characters changed as well, such as quotes and semicolons in scripts.
      return (
        changesBetweenWords(text, from, before, after) ?? [
          ...changesTo(text, text.slice(0, from) + after + text.slice(to, text.length))
        ]
      )
    if (!isSameSpan(before, beforeEnd, beforeStart, after, afterEnd, afterStart))
      changes.push({
        from: from + beforeEnd,
        to: from + beforeStart,
        insert: text.create(after.slice(afterEnd, afterStart))
      })
    if (isDone) return changes
    beforeEnd = beforeStart + 1
    afterEnd = afterStart + 1
  }
}

/** Names and numbers, with everything that is not ASCII. The rest is punctuation and white space. */
const WORDS = /\.?\d[\w.$]*|[\w$\u0080-\uffff]+/g
/** Text between two words is rarely this long. Comparing it costs its length squared. */
const MOST_COMPARED = 10_000

/** Changes only what is between the same words, or returns null if there are other words. */
function changesBetweenWords(
  text: Text,
  offset: number,
  before: string,
  after: string
): Change[] | null {
  const words = [...before.matchAll(WORDS)]
  const wordsAfter = [...after.matchAll(WORDS)]
  if (words.length !== wordsAfter.length) return null
  const changes: Change[] = []
  let from = 0
  let fromAfter = 0
  for (let index = 0; index <= words.length; index++) {
    const word = words[index]
    const wordAfter = wordsAfter[index]
    const to = word?.index ?? before.length
    const toAfter = wordAfter?.index ?? after.length
    addChanges(
      changes,
      text,
      offset + from,
      before.slice(from, to),
      after.slice(fromAfter, toAfter)
    )
    if (!word || !wordAfter) break
    from = to + word[0].length
    fromAfter = toAfter + wordAfter[0].length
    if (word[0] !== wordAfter[0])
      changes.push({ from: offset + to, to: offset + from, insert: text.create(wordAfter[0]) })
  }
  return changes
}

/** Adds what turns one short text into another, and keeps the most characters that it can. */
function addChanges(
  changes: Change[],
  text: Text,
  offset: number,
  before: string,
  after: string
): void {
  if (before === after) return
  const width = after.length + 1
  const isLong = before.length * after.length > MOST_COMPARED
  // How many characters stay the same from a place in both texts on.
  const same = new Uint16Array(isLong ? 0 : (before.length + 1) * width)
  if (!isLong)
    for (let i = before.length - 1; i >= 0; i--)
      for (let j = after.length - 1; j >= 0; j--)
        same[i * width + j] =
          before[i] === after[j]
            ? same[(i + 1) * width + j + 1]! + 1
            : Math.max(same[(i + 1) * width + j]!, same[i * width + j + 1]!)
  let i = 0
  let j = 0
  while (i < before.length || j < after.length) {
    const from = i
    const fromAfter = j
    while (
      (i < before.length || j < after.length) &&
      (isLong || i === before.length || j === after.length || before[i] !== after[j])
    )
      if (
        j === after.length ||
        (i < before.length && same[(i + 1) * width + j]! >= same[i * width + j + 1]!)
      )
        i++
      else j++
    if (i > from || j > fromAfter)
      changes.push({
        from: offset + from,
        to: offset + i,
        insert: text.create(after.slice(fromAfter, j))
      })
    while (i < before.length && j < after.length && before[i] === after[j]) {
      i++
      j++
    }
  }
}

function skipWhitespace(text: string, offset: number): number {
  for (; offset < text.length; offset++) {
    const code = text.charCodeAt(offset)
    if (code !== 32 && !(code >= 9 && code <= 13)) break
  }
  return offset
}

function isSameSpan(
  a: string,
  from: number,
  to: number,
  b: string,
  fromInB: number,
  toInB: number
): boolean {
  if (to - from !== toInB - fromInB) return false
  while (from < to) if (a.charCodeAt(from++) !== b.charCodeAt(fromInB++)) return false
  return true
}
