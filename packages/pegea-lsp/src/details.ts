import { changesTo, type Change, type Text } from '@salpland/pegea'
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

export function renderProblem(
  host: HoverHost,
  hide: () => void,
  { from, to, diagnostic }: Problem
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
    button.onclick = () => host.openLocations([location])
    line.append(button, ` ${text}`)
  }
  const footer = add('div', '', 'salp-popup-footer')
  if (host.quickFix && host.confirmed?.(from, to)) {
    const button = document.createElement('button')
    button.textContent = 'Quick fix'
    button.onclick = () => {
      hide()
      host.quickFix!(from, to)
    }
    footer.append(button)
  }
  const href = codeDescription?.href
  if (href && /^https?:/i.test(href)) {
    const button = document.createElement('button')
    button.textContent = 'Documentation'
    button.onclick = () => host.openPage(href)
    footer.append(button)
  }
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
 * Formatters usually answer with all of the text. Only the white space between words is different,
 * and changing no more than that keeps carets, folds and problems where they are.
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
      // Characters changed as well, so this replaces everything between what stays the same.
      return [...changesTo(text, text.slice(0, from) + after + text.slice(to, text.length))]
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
