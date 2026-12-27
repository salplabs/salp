// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  decorateDocumentation,
  handleDocumentationClick,
  renderDocumentation
} from './documentation'
import { docToHTML } from './text'
import type { LSPPlugin } from './plugin'

const identityCard = [
  '### Item',
  '',
  '**`demo:sword`**',
  '',
  '> `BP/items/sword.json`',
  '',
  '[Jump to definition](file:///workspace/BP/items/sword.json) · [Docs](https://bedrock.dev/docs/stable/Items)'
].join('\n')

const membershipCard = [
  '### Family',
  '',
  '**`mob`**',
  '',
  '*Defined in 10 behaviors*',
  '',
  '- [`demo:e0`](file:///workspace/BP/entities/e0.json)  ',
  '  `BP/entities/e0.json`',
  '',
  '*…and 9 more*'
].join('\n')

function render(markdown: string, plugin = pluginDouble()) {
  const root = document.createElement('div')
  renderDocumentation(plugin, root, docToHTML(markdown, 'markdown') as string)
  document.body.appendChild(root)
  return { root, plugin }
}

function pluginDouble(openExternalLink?: (url: string) => void | Promise<void>) {
  const displayFile = vi.fn().mockResolvedValue(null)
  return {
    client: { config: { openExternalLink }, workspace: { displayFile } },
    reportError: vi.fn(),
    fromPosition: vi.fn()
  } as unknown as LSPPlugin & {
    client: { workspace: { displayFile: typeof displayFile } }
    reportError: ReturnType<typeof vi.fn>
  }
}

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('documentation cards', () => {
  it('tags an identity card and its action row', () => {
    const { root } = render(identityCard)
    expect(root.classList.contains('cm-lsp-card')).toBe(true)
    expect(root.querySelector('blockquote')?.classList.contains('cm-lsp-location')).toBe(true)
    const actions = root.querySelector('p.cm-lsp-actions')!
    expect(actions.textContent).toBe('Jump to definition' + 'Docs')
    expect(actions.querySelector('a[href^="file:"]')?.classList.contains('cm-lsp-link-file')).toBe(
      true
    )
    const docs = actions.querySelector<HTMLAnchorElement>('a[href^="https:"]')!
    expect(docs.classList.contains('cm-lsp-link-external')).toBe(true)
    expect(docs.rel).toBe('noopener noreferrer')
  })

  it('tags the member list of a membership card', () => {
    const { root } = render(membershipCard)
    expect(root.querySelector('ul')?.classList.contains('cm-lsp-members')).toBe(true)
    expect(root.querySelectorAll('li')).toHaveLength(1)
    expect(root.querySelector('p.cm-lsp-actions')).toBeNull()
  })

  it('turns allowed values into chips but leaves prose alone', () => {
    const { root } = render(
      '### Property\n\n**`minecraft:health`**\n\nHit points.\n\n#### Allowed values\n\n`a` `b` `c`\n\n*…and 6 more*'
    )
    const chips = root.querySelector('p.cm-lsp-values')!
    expect(chips.querySelectorAll('code')).toHaveLength(3)
    expect(root.querySelectorAll('p.cm-lsp-values')).toHaveLength(1)
    const prose = render('### Property\n\n#### Allowed values\n\nsee `a` for details').root
    expect(prose.querySelector('.cm-lsp-values')).toBeNull()
  })

  it('leaves ordinary documentation undecorated', () => {
    const root = document.createElement('div')
    root.innerHTML = docToHTML(
      'Plain **docs** with a [link](https://example.com).',
      'markdown'
    ) as string
    decorateDocumentation(root)
    expect(root.classList.contains('cm-lsp-card')).toBe(false)
    expect(root.querySelector('p.cm-lsp-actions')).toBeNull()
  })
})

describe('documentation links', () => {
  it('opens web links through the host opener instead of navigating the webview', () => {
    const open = vi.fn()
    const { root } = render(identityCard, pluginDouble(open))
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    root.querySelector('a[href^="https:"]')!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(open).toHaveBeenCalledWith('https://bedrock.dev/docs/stable/Items')
  })

  it('falls back to a noopener window when the host has no opener', () => {
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
    const { root } = render(identityCard)
    root.querySelector<HTMLElement>('a[href^="https:"]')!.click()
    expect(windowOpen).toHaveBeenCalledWith(
      'https://bedrock.dev/docs/stable/Items',
      '_blank',
      'noopener,noreferrer'
    )
  })

  it('reports a failed host opener without throwing', async () => {
    const { root, plugin } = render(
      identityCard,
      pluginDouble(() => Promise.reject(new Error('denied')))
    )
    root.querySelector<HTMLElement>('a[href^="https:"]')!.click()
    await vi.waitFor(() => expect(plugin.reportError).toHaveBeenCalled())
  })

  it('opens file links in the editor', () => {
    const { root, plugin } = render(identityCard)
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    root.querySelector('a[href^="file:"]')!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(plugin.client.workspace.displayFile).toHaveBeenCalledWith(
      'file:///workspace/BP/items/sword.json'
    )
  })

  it('routes file links through the host opener with the fragment position', async () => {
    const openFileLink = vi.fn()
    const plugin = pluginDouble()
    ;(plugin.client.config as { openFileLink?: unknown }).openFileLink = openFileLink
    const { root } = render('[Open](file:///workspace/BP/a.json#L12:3)', plugin)
    root.querySelector<HTMLElement>('a')!.click()
    await vi.waitFor(() =>
      expect(openFileLink).toHaveBeenCalledWith('file:///workspace/BP/a.json', {
        line: 11,
        character: 2
      })
    )
    expect(plugin.client.workspace.displayFile).not.toHaveBeenCalled()
  })

  it('swallows unsupported schemes so the webview never navigates', () => {
    const root = document.createElement('div')
    root.innerHTML = '<a href="ftp://example.com/x">x</a>'
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    root.addEventListener('click', e => handleDocumentationClick(pluginDouble(), e))
    root.querySelector('a')!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('documentation theme', () => {
  const theme = {
    classes: {
      kicker: 'k-badge',
      titleCode: 'k-title',
      actions: 'k-actions',
      action: 'k-btn',
      value: 'k-chip',
      member: 'k-row',
      icon: 'k-icon'
    },
    attributes: { action: { 'data-tone': 'default' } },
    icons: {
      arrow: '<svg data-icon="arrow"></svg>',
      external: '<svg data-icon="external"></svg>',
      file: '<svg data-icon="file"></svg>'
    }
  }
  function themed(markdown: string) {
    const root = document.createElement('div')
    root.innerHTML = docToHTML(markdown, 'markdown') as string
    decorateDocumentation(root, theme)
    return root
  }

  it('applies host classes, attributes and icons to card regions', () => {
    const root = themed(identityCard)
    expect(root.querySelector('h3')?.classList.contains('k-badge')).toBe(true)
    expect(root.querySelector('p > strong > code')?.classList.contains('k-title')).toBe(true)
    const [open, docs] = Array.from(root.querySelectorAll('.k-actions a'))
    expect(open!.classList.contains('k-btn')).toBe(true)
    expect(open!.getAttribute('data-tone')).toBe('default')
    expect(open!.querySelector('[data-icon="arrow"]')).not.toBeNull()
    expect(docs!.querySelector('[data-icon="external"]')).not.toBeNull()
    expect(root.querySelector('blockquote > .k-icon [data-icon="file"]')).not.toBeNull()
  })

  it('styles member rows and value chips', () => {
    expect(themed(membershipCard).querySelectorAll('li.k-row')).toHaveLength(1)
    const chips = themed('### Property\n\n**`a`**\n\n#### Allowed values\n\n`x` `y`')
    expect(chips.querySelectorAll('code.k-chip')).toHaveLength(2)
  })
})
