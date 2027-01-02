import type * as lsp from 'vscode-languageserver-protocol'

const FILE_LINK = /^file:/i

export interface DocumentationHost {
  readonly theme?: DocumentationTheme
  /** Opens a `file:` link from a text, at a position if it has one. */
  openFile(uri: string, position?: lsp.Position): void
  /** Opens a web page outside of the application. */
  openPage(url: string): void
  /** Colors code of a language. By default, it stays plain. */
  highlight?(code: string, language: string): Node | null
}

/** Renders a text of the server into an element. */
export async function renderDocumentation(
  content: string | lsp.MarkupContent | lsp.MarkedString | lsp.MarkedString[],
  host: DocumentationHost
): Promise<HTMLElement> {
  const element = document.createElement('div')
  element.className = 'pegea-doc'
  if (typeof content === 'object' && 'kind' in content && content.kind === 'plaintext') {
    element.textContent = content.value
    element.style.whiteSpace = 'pre-wrap'
    return element
  }
  const { decorate, parseMarkdown } = await import('./markdown')
  element.innerHTML = parseMarkdown(markdownOf(content))
  if (host.highlight)
    for (const code of element.querySelectorAll('pre>code')) {
      const language = /language-(\S+)/.exec(code.className)?.[1] ?? ''
      const colored = host.highlight(code.textContent, language)
      if (colored) code.replaceChildren(colored)
    }
  decorate(element, host.theme)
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
