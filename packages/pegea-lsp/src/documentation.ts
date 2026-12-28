import type * as lsp from 'vscode-languageserver-protocol'

const FILE_LINK = /^file:/i
const EXTERNAL_LINK = /^https?:/i

export interface DocumentationHost {
  readonly theme?: DocumentationTheme
  /** Opens a `file:` link from a text, at a position if it has one. */
  openFile(uri: string, position?: lsp.Position): void
  /** Opens a web page outside of the application. */
  openPage(url: string): void
  /** Colors code of a language. By default, it stays plain. */
  highlight?(code: string, language: string): Node | null
}

let parser: Promise<(text: string) => string> | undefined

/** Loads the Markdown parser when the first text has to be shown. */
function loadParser(): Promise<(text: string) => string> {
  parser ??= import('marked').then(({ Marked }) => {
    const marked = new Marked({
      renderer: {
        // Texts come from projects of other people, so their HTML stays text.
        html: ({ text }) => escapeHtml(text),
        link({ href, tokens }) {
          const text = this.parser.parseInline(tokens)
          if (!FILE_LINK.test(href) && !EXTERNAL_LINK.test(href)) return text
          return `<a href="${escapeHtml(href)}">${text}</a>`
        },
        image: ({ text }) => escapeHtml(text)
      }
    })
    return text => marked.parse(text, { async: false })
  })
  return parser
}

const ESCAPES: Record<string, string> = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }
const escapeHtml = (text: string) => text.replace(/[<>&"]/g, char => ESCAPES[char]!)

/** Renders a text of the server into an element. */
export async function renderDocumentation(
  content: string | lsp.MarkupContent | lsp.MarkedString | lsp.MarkedString[],
  host: DocumentationHost
): Promise<HTMLElement> {
  const element = document.createElement('div')
  element.className = 'salp-doc'
  if (typeof content === 'object' && 'kind' in content && content.kind === 'plaintext') {
    element.textContent = content.value
    element.style.whiteSpace = 'pre-wrap'
    return element
  }
  const parse = await loadParser()
  element.innerHTML = parse(markdownOf(content))
  if (host.highlight)
    for (const code of element.querySelectorAll('pre>code')) {
      const language = /language-(\S+)/.exec(code.className)?.[1] ?? ''
      const colored = host.highlight(code.textContent, language)
      if (colored) code.replaceChildren(colored)
    }
  decorateDocumentation(element, host.theme)
  element.addEventListener('click', event => openLink(event, host))
  return element
}

function markdownOf(
  content: string | lsp.MarkupContent | lsp.MarkedString | lsp.MarkedString[]
): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(markdownOf).join('\n\n')
  if ('kind' in content) return content.value
  return `\`\`\`${content.language}\n${content.value}\n\`\`\``
}

/** Links must never lead the page of the application away. */
function openLink(event: MouseEvent, host: DocumentationHost): void {
  const link = (event.target as Element).closest('a[href]')
  const href = link?.getAttribute('href')
  if (!href) return
  event.preventDefault()
  event.stopPropagation()
  if (!FILE_LINK.test(href)) return host.openPage(href)
  const [uri, place] = href.split('#', 2)
  const found = /^L?(\d+)(?::(\d+))?$/i.exec(place ?? '')
  host.openFile(
    uri!,
    found
      ? {
          line: Math.max(0, Number(found[1]) - 1),
          character: Math.max(0, Number(found[2] ?? 1) - 1)
        }
      : undefined
  )
}

// Regions of a reference/schema card that a host can style.
export type DocumentationSlot =
  | 'card'
  | 'kicker'
  | 'title'
  | 'titleCode'
  | 'location'
  | 'locationText'
  | 'locationCode'
  | 'icon'
  | 'members'
  | 'member'
  | 'memberLink'
  | 'memberId'
  | 'memberPath'
  | 'memberBreak'
  | 'meta'
  | 'metaText'
  | 'actions'
  | 'action'
  | 'valuesHeading'
  | 'values'
  | 'value'
  | 'link'

export type DocumentationIconName = 'file' | 'arrow' | 'external'

// Host styling for rendered documentation cards. The server sends plain
// Markdown; the client tags its structure and the host supplies classes
// (and optional trusted SVG markup) per region, so no stylesheet is needed.
export type DocumentationTheme = {
  classes?: Partial<Record<DocumentationSlot, string>>
  attributes?: Partial<Record<DocumentationSlot, Record<string, string>>>
  icons?: Partial<Record<DocumentationIconName, string>>
}

function style(el: Element, slot: DocumentationSlot, theme: DocumentationTheme | undefined) {
  const classes = theme?.classes?.[slot]
  if (classes) el.classList.add(...classes.split(/\s+/).filter(Boolean))
  const attributes = theme?.attributes?.[slot]
  if (attributes)
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value)
}

function icon(
  theme: DocumentationTheme | undefined,
  name: DocumentationIconName
): HTMLElement | null {
  const svg = theme?.icons?.[name]
  if (!svg) return null
  const span = document.createElement('span')
  span.setAttribute('aria-hidden', 'true')
  span.innerHTML = svg
  style(span, 'icon', theme)
  return span
}

// Tag rendered server Markdown so reference cards (kicker, value, location,
// member list, allowed values, action row) can be laid out without the
// server sending HTML. Unknown Markdown is left untouched.
export function decorateDocumentation(root: HTMLElement, theme?: DocumentationTheme) {
  const first = root.firstElementChild
  if (first?.tagName == 'H3') {
    root.classList.add('salp-doc-card')
    style(root, 'card', theme)
    first.classList.add('salp-doc-kicker')
    style(first, 'kicker', theme)
  }

  for (const paragraph of root.querySelectorAll(':scope > p')) {
    const strong = paragraph.firstElementChild
    const code = strong?.tagName == 'STRONG' ? strong.firstElementChild : null
    if (code?.tagName == 'CODE' && paragraph.children.length == 1) {
      style(paragraph, 'title', theme)
      style(code, 'titleCode', theme)
    }
    const em = paragraph.firstElementChild
    if (em?.tagName == 'EM' && paragraph.children.length == 1) {
      style(paragraph, 'meta', theme)
      style(em, 'metaText', theme)
    }
  }

  for (const quote of root.querySelectorAll('blockquote')) {
    if (!quote.querySelector('code')) continue
    quote.classList.add('salp-doc-location')
    style(quote, 'location', theme)
    for (const text of quote.querySelectorAll('p')) style(text, 'locationText', theme)
    for (const code of quote.querySelectorAll('code')) style(code, 'locationCode', theme)
    const glyph = icon(theme, 'file')
    if (glyph) quote.prepend(glyph)
  }

  for (const list of root.querySelectorAll('ul')) {
    if (!list.querySelector('li > a')) continue
    list.classList.add('salp-doc-members')
    style(list, 'members', theme)
    for (const item of list.querySelectorAll(':scope > li')) {
      style(item, 'member', theme)
      for (const child of Array.from(item.children)) {
        if (child.tagName == 'A') {
          style(child, 'memberLink', theme)
          for (const code of child.querySelectorAll('code')) style(code, 'memberId', theme)
        } else if (child.tagName == 'CODE') style(child, 'memberPath', theme)
        else if (child.tagName == 'BR') style(child, 'memberBreak', theme)
      }
    }
  }

  // "#### Allowed values" followed by a paragraph of inline code becomes chips.
  for (const heading of root.querySelectorAll('h4')) {
    style(heading, 'valuesHeading', theme)
    const chips = heading.nextElementSibling
    if (
      chips?.tagName == 'P' &&
      chips.querySelector('code') &&
      !Array.from(chips.childNodes).some(node =>
        node.nodeType == Node.TEXT_NODE
          ? (node.textContent || '').trim() != ''
          : node.nodeName != 'CODE'
      )
    ) {
      chips.classList.add('salp-doc-values')
      style(chips, 'values', theme)
      for (const code of chips.querySelectorAll('code')) style(code, 'value', theme)
    }
  }

  // On a card, a final paragraph made only of links (and " · " separators) is the action row.
  const last = root.lastElementChild
  if (
    root.classList.contains('salp-doc-card') &&
    last &&
    last != first &&
    last.tagName == 'P' &&
    last.querySelector('a') &&
    !Array.from(last.childNodes).some(node =>
      node.nodeType == Node.TEXT_NODE
        ? (node.textContent || '').replace(/[\s·]/g, '') != ''
        : node.nodeName != 'A'
    )
  ) {
    last.classList.add('salp-doc-actions')
    style(last, 'actions', theme)
    // Drop the " · " separators; the row spaces its links with CSS instead.
    for (const node of Array.from(last.childNodes))
      if (node.nodeType == Node.TEXT_NODE) node.remove()
    for (const anchor of last.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      style(anchor, 'action', theme)
      const glyph = icon(
        theme,
        FILE_LINK.test(anchor.getAttribute('href') || '') ? 'arrow' : 'external'
      )
      if (glyph) anchor.append(glyph)
    }
  }

  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = anchor.getAttribute('href') || ''
    if (FILE_LINK.test(href)) anchor.classList.add('salp-doc-link', 'salp-doc-link-file')
    else if (EXTERNAL_LINK.test(href)) {
      anchor.classList.add('salp-doc-link', 'salp-doc-link-external')
      anchor.rel = 'noopener noreferrer'
      anchor.removeAttribute('target')
      if (!anchor.closest('.salp-doc-actions')) {
        style(anchor, 'link', theme)
        const glyph = icon(theme, 'external')
        if (glyph) anchor.append(glyph)
      }
    }
  }
}
