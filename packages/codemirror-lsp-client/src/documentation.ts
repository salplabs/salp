import type { LSPPlugin } from './plugin'

const FILE_LINK = /^file:/i
const EXTERNAL_LINK = /^https?:/i

function parseFileLink(href: string) {
  const hash = href.indexOf('#')
  const uri = hash >= 0 ? href.slice(0, hash) : href
  const match = /^L?(\d+)(?::(\d+))?$/i.exec(hash >= 0 ? href.slice(hash + 1) : '')
  const position = match
    ? { line: Math.max(0, Number(match[1]) - 1), character: Math.max(0, Number(match[2] ?? 1) - 1) }
    : undefined
  return { uri, position }
}

/// Open a `file:` link, optionally with an `#L<line>[:<column>]` fragment.
/// Hosts that route opens through their own file openers (editor choice, tab
/// groups, reuse) provide `openFileLink`; otherwise the workspace shows the
/// file in a text editor.
function openFileLink(plugin: LSPPlugin, href: string) {
  const { uri, position } = parseFileLink(href)
  const open = plugin.client.config.openFileLink
  if (open) {
    Promise.resolve()
      .then(() => open(uri, position))
      .catch(error => plugin.reportError('Could not open file', error, { nonBlocking: true }))
    return
  }
  void plugin.client.workspace.displayFile(uri).then(target => {
    if (!target || !position) return
    target.dispatch({
      selection: { anchor: plugin.fromPosition(position, target.state.doc) },
      scrollIntoView: true,
      userEvent: 'select.definition'
    })
  })
}

/// Hand a web link to the host so it opens in the user's default browser
/// rather than navigating the editor's own webview.
export function openExternalLink(plugin: LSPPlugin, href: string) {
  const open = plugin.client.config.openExternalLink
  if (open) {
    try {
      const pending = open(href) as unknown
      if (pending instanceof Promise)
        pending.catch(error =>
          plugin.reportError('Could not open link', error, { nonBlocking: true })
        )
    } catch (error) {
      plugin.reportError('Could not open link', error, { nonBlocking: true })
    }
  } else if (typeof window != 'undefined') {
    window.open(href, '_blank', 'noopener,noreferrer')
  }
}

/// Route clicks on documentation links: `file:` targets open inside the
/// editor, web links go to the host's external opener. Other links are inert.
export function handleDocumentationClick(plugin: LSPPlugin, event: Event) {
  const anchor = (event.target instanceof Element ? event.target : null)?.closest('a[href]')
  if (!anchor) return
  const href = anchor.getAttribute('href')
  if (!href) return
  const file = FILE_LINK.test(href)
  const external = EXTERNAL_LINK.test(href)
  // Never let the webview navigate away from the IDE.
  event.preventDefault()
  event.stopPropagation()
  if (file) openFileLink(plugin, href)
  else if (external) openExternalLink(plugin, href)
}

/// Regions of a reference/schema card that a host can style.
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

/// Host styling for rendered documentation cards. The server sends plain
/// Markdown; the client tags its structure and the host supplies classes
/// (and optional trusted SVG markup) per region, so no stylesheet is needed.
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

/// Tag rendered server Markdown so reference cards (kicker, value, location,
/// member list, allowed values, action row) can be laid out without the
/// server sending HTML. Unknown Markdown is left untouched.
export function decorateDocumentation(root: HTMLElement, theme?: DocumentationTheme) {
  const first = root.firstElementChild
  if (first?.tagName == 'H3') {
    root.classList.add('cm-lsp-card')
    style(root, 'card', theme)
    first.classList.add('cm-lsp-kicker')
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
    quote.classList.add('cm-lsp-location')
    style(quote, 'location', theme)
    for (const text of quote.querySelectorAll('p')) style(text, 'locationText', theme)
    for (const code of quote.querySelectorAll('code')) style(code, 'locationCode', theme)
    const glyph = icon(theme, 'file')
    if (glyph) quote.prepend(glyph)
  }

  for (const list of root.querySelectorAll('ul')) {
    if (!list.querySelector('li > a')) continue
    list.classList.add('cm-lsp-members')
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
      chips.classList.add('cm-lsp-values')
      style(chips, 'values', theme)
      for (const code of chips.querySelectorAll('code')) style(code, 'value', theme)
    }
  }

  // On a card, a final paragraph made only of links (and " · " separators) is the action row.
  const last = root.lastElementChild
  if (
    root.classList.contains('cm-lsp-card') &&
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
    last.classList.add('cm-lsp-actions')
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
    if (FILE_LINK.test(href)) anchor.classList.add('cm-lsp-link', 'cm-lsp-link-file')
    else if (EXTERNAL_LINK.test(href)) {
      anchor.classList.add('cm-lsp-link', 'cm-lsp-link-external')
      anchor.rel = 'noopener noreferrer'
      anchor.removeAttribute('target')
      if (!anchor.closest('.cm-lsp-actions')) {
        style(anchor, 'link', theme)
        const glyph = icon(theme, 'external')
        if (glyph) anchor.append(glyph)
      }
    }
  }
}

/// Fill `elt` with rendered documentation and wire its links.
export function renderDocumentation(plugin: LSPPlugin, elt: HTMLElement, html: string) {
  elt.innerHTML = html
  decorateDocumentation(elt, plugin.client.config.documentationTheme)
  elt.addEventListener('click', event => handleDocumentationClick(plugin, event))
}
