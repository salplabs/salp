import { changesTo, installStyle, type Change, type Text } from '@salpland/pegea'
import type { Problem } from './diagnostics'
import type { HoverHost } from './hover'
import type { PopupPart } from './popup'

const PROBLEM_STYLE = `
.salp-popup-problem{display:grid;grid-template-columns:16px minmax(0,1fr);column-gap:8px;row-gap:4px}
.salp-popup-problem>*{grid-column:2}
.salp-popup-problem>svg{grid-column:1;width:16px;height:18px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
.salp-popup-text.salp-popup-problem>p{margin:0}
.salp-popup-text.salp-popup-problem code{padding:1px 4px;border-radius:4px;background:color-mix(in srgb,currentColor 9%,transparent);font-size:11px}
.salp-popup-help,.salp-popup-source{color:var(--salp-popup-faded,light-dark(#78716c,#a8a29e))}
.salp-popup-footer{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 12px}
.salp-popup-problem .salp-popup-footer button{font-weight:500}
.salp-popup-footer button:hover{text-decoration:underline}
.salp-popup-source{font-size:11px;margin-left:auto}
`

const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const
/** A cross or an exclamation mark in a circle, a triangle, and a dot in a circle. */
const CIRCLE = 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z'
const ICONS = [
  `${CIRCLE}M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4`,
  'M8 2 1.6 13.5h12.8ZM8 6.5v3.2M8 11.6v.1',
  `${CIRCLE}M8 7.4v3.8M8 4.8v.1`,
  `${CIRCLE}M8 7.4v3.8M8 4.8v.1`
]

/** Each renderer mounts into a fresh element and returns its disposer. */
export interface PopupRenderers {
  renderProblem?(element: HTMLElement, problem: ProblemDetails): () => void
  renderSignature?(element: HTMLElement, signature: SignatureDetails): () => void
}

type Message = readonly (string | { code: string })[]

export interface ProblemDetails {
  severity: (typeof SEVERITIES)[number]
  message: Message
  help?: Message
  related: readonly { label: string; message: string; open(): void }[]
  quickFix?: () => void
  documentation?: () => void
  origin: string
}

/** Only matched backticks on one line denote code. */
function withCode(text: string): Message {
  return text.split(/`([^`\n]+)`/).map((part, index) => (index % 2 ? { code: part } : part))
}

export function problemPart(
  host: HoverHost,
  hide: () => void,
  { from, to, diagnostic }: Problem
): PopupPart {
  const { message, severity = 1, source, code, codeDescription, relatedInformation } = diagnostic
  const { help } = (diagnostic.data ?? {}) as { help?: unknown }
  const href = codeDescription?.href
  // The name of a rule starts with where it comes from, a number does not.
  const isRule = typeof code === 'string' && code.includes('/')
  const details: ProblemDetails = {
    severity: SEVERITIES[severity - 1] ?? 'error',
    message: withCode(typeof message === 'string' ? message : (message as { value: string }).value),
    help: typeof help === 'string' && help.trim() ? withCode(help) : undefined,
    related: (relatedInformation ?? []).map(({ location, message }) => {
      const { uri, range } = location
      let name = uri.slice(uri.lastIndexOf('/') + 1)
      try {
        name = decodeURIComponent(name)
      } catch {
        // A malformed escape should not hide the rest of the diagnostic.
      }
      return {
        label: `${name}:${range.start.line + 1}:${range.start.character + 1}`,
        message,
        open: () => host.openLocations([location])
      }
    }),
    quickFix:
      host.quickFix && host.confirmed?.(from, to)
        ? () => {
            hide()
            host.quickFix!(from, to)
          }
        : undefined,
    documentation: href && /^https?:/i.test(href) ? () => host.openPage(href) : undefined,
    origin: isRule ? code : [source, code].filter(part => part !== undefined).join(' ')
  }
  const { renderProblem } = host
  return renderProblem ? element => renderProblem(element, details) : plainProblem(details)
}

function plainProblem({
  severity,
  message,
  help,
  related,
  quickFix,
  documentation,
  origin
}: ProblemDetails): HTMLElement {
  installStyle(PROBLEM_STYLE)
  const element = document.createElement('div')
  element.className = 'salp-popup-problem'
  const add = (tag: string, className = '') => {
    const part = document.createElement(tag)
    part.className = className
    element.append(part)
    return part
  }
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.setAttribute('viewBox', '0 0 16 16')
  icon.setAttribute('aria-label', severity)
  icon.innerHTML = `<path d="${ICONS[SEVERITIES.indexOf(severity)]!}"/>`
  icon.style.color = `var(--salp-code-${severity})`
  element.append(icon)
  const paragraph = (parts: Message, className?: string) => {
    const line = add('p', className)
    for (const part of parts) {
      if (typeof part === 'string') line.append(part)
      else {
        const code = document.createElement('code')
        code.textContent = part.code
        line.append(code)
      }
    }
  }
  const button = (parent: HTMLElement, label: string, run: () => void) => {
    const action = document.createElement('button')
    action.type = 'button'
    action.textContent = label
    action.onclick = run
    parent.append(action)
  }
  paragraph(message)
  if (help) paragraph(help, 'salp-popup-help')
  for (const item of related) {
    const line = add('p')
    button(line, item.label, item.open)
    line.append(` ${item.message}`)
  }
  const footer = add('div', 'salp-popup-footer')
  if (quickFix) button(footer, 'Quick fix', quickFix)
  if (documentation) button(footer, 'Documentation', documentation)
  if (origin) {
    const name = document.createElement('span')
    name.className = 'salp-popup-source'
    name.textContent = origin
    footer.append(name)
  }
  if (!footer.childNodes.length) footer.remove()
  return element
}

export interface SignatureDetails {
  counter?: string
  before: string
  parameter: string
  after: string
}

export function signatureHeader(
  label: string,
  name: string | [number, number] | undefined,
  active: number,
  count: number,
  renderSignature: PopupRenderers['renderSignature']
): PopupPart {
  const from = typeof name === 'string' ? label.indexOf(name) : (name?.[0] ?? -1)
  const to = typeof name === 'string' ? from + name.length : (name?.[1] ?? -1)
  const valid = from >= 0 && to > from && to <= label.length
  const details: SignatureDetails = {
    counter: count > 1 ? `${active + 1}/${count}` : undefined,
    before: valid ? label.slice(0, from) : label,
    parameter: valid ? label.slice(from, to) : '',
    after: valid ? label.slice(to) : ''
  }
  return renderSignature ? element => renderSignature(element, details) : plainSignature(details)
}

function plainSignature({ counter, before, parameter, after }: SignatureDetails): HTMLElement {
  const element = document.createElement('div')
  const code = document.createElement('code')
  code.textContent = before
  if (parameter) {
    const strong = document.createElement('strong')
    strong.textContent = parameter
    code.append(strong, after)
  }
  if (counter) element.append(`${counter} `)
  element.append(code)
  return element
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
