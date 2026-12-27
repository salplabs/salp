import type * as lsp from 'vscode-languageserver-protocol'
import {
  EditorView,
  ViewPlugin,
  hoverTooltip,
  type Tooltip,
  type ViewUpdate
} from '@codemirror/view'
import { Facet, type Extension } from '@codemirror/state'
import { language as languageFacet, highlightingFor } from '@codemirror/language'
import { highlightCode } from '@lezer/highlight'
import { fromPosition } from './pos'
import { escHTML } from './text'
import { LSPPlugin } from './plugin'
import { isTransientLspError } from './errors'
import { renderDocumentation } from './documentation'

/// Extra content a host can contribute to the hover at a position, shown in
/// the same tooltip as the language server's answer (or alone when the server
/// has none). `markdown` stands in for the server card when there is no server
/// content; `media` is placed right under the card's kicker.
export type HoverSection = { from: number; to: number; markdown?: string; media?: HTMLElement }
export const hoverSections =
  Facet.define<
    (view: EditorView, pos: number) => HoverSection | null | Promise<HoverSection | null>
  >()

const hoverRequests = ViewPlugin.fromClass(
  class {
    active: { plugin: LSPPlugin; params: lsp.HoverParams } | null = null
    destroyed = false

    cancel() {
      const request = this.active
      this.active = null
      if (request) request.plugin.client.cancelRequest(request.params)
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        (update.focusChanged && !update.view.hasFocus)
      )
        this.cancel()
    }

    destroy() {
      this.destroyed = true
      this.cancel()
    }
  },
  {
    eventHandlers: {
      mouseleave() {
        this.cancel()
      }
    }
  }
)
/// Create an extension that queries the language server for hover
/// tooltips when the user hovers over the code with their pointer,
/// and displays a tooltip when the server provides one.
export function hoverTooltips(config: { hoverTime?: number } = {}): Extension {
  return [
    hoverRequests,
    hoverTooltip(lspTooltipSource, {
      hideOn: tr => tr.docChanged,
      hoverTime: config.hoverTime
    })
  ]
}

/** @internal */
export async function lspTooltipSource(view: EditorView, pos: number): Promise<Tooltip | null> {
  const plugin = LSPPlugin.get(view)
  const requests = view.plugin(hoverRequests)
  if (!plugin || !requests || requests.destroyed) return null
  requests.cancel()
  if (plugin.client.hasCapability('hoverProvider') === false) return null
  const doc = view.state.doc
  const request = (requests.active = {
    plugin,
    params: {
      position: plugin.toPosition(pos),
      textDocument: { uri: plugin.uri }
    }
  })
  try {
    await plugin.client.initializing
    if (
      requests.active !== request ||
      LSPPlugin.get(view) !== plugin ||
      requests.destroyed ||
      plugin.client.hasCapability('hoverProvider') === false
    )
      return null
    plugin.client.sync()
    const pending = Promise.all(
      view.state.facet(hoverSections).map(source =>
        Promise.resolve()
          .then(() => source(view, pos))
          .catch(() => null)
      )
    )
    const result = await plugin.client.request<lsp.HoverParams, lsp.Hover | null>(
      'textDocument/hover',
      request.params
    )
    const sections = (await pending).filter((section): section is HoverSection => !!section)
    if (
      requests.active !== request ||
      requests.destroyed ||
      view.state.doc !== doc ||
      LSPPlugin.get(view) !== plugin ||
      (!result && !sections.length)
    )
      return null
    const first = sections[0]
    const range = result?.range
      ? { from: fromPosition(doc, result.range.start), to: fromPosition(doc, result.range.end) }
      : first
        ? { from: first.from, to: first.to }
        : { from: pos, to: pos }
    return {
      pos: range.from,
      end: range.to,
      create() {
        let elt = document.createElement('div')
        elt.className = 'cm-lsp-hover-tooltip cm-lsp-documentation'
        let markdown = result ? null : sections.find(section => section.markdown)?.markdown
        renderDocumentation(
          plugin,
          elt,
          result
            ? renderTooltipContent(plugin, result.contents)
            : plugin.docToHTML(markdown || '', 'markdown')
        )
        for (const section of sections) {
          if (!section.media) continue
          let kicker = elt.firstElementChild
          if (kicker?.tagName == 'H3') kicker.after(section.media)
          else elt.prepend(section.media)
        }
        return { dom: elt }
      },
      above: true
    }
  } catch (error) {
    if (requests.active === request && !isTransientLspError(error))
      plugin.reportError('Hover request failed', error, { nonBlocking: true })
    return null
  } finally {
    if (requests.active === request) requests.active = null
  }
}

function renderTooltipContent(
  plugin: LSPPlugin,
  value: string | lsp.MarkupContent | lsp.MarkedString | lsp.MarkedString[]
) {
  if (Array.isArray(value)) return value.map(m => renderCode(plugin, m)).join('<br>')
  if (typeof value == 'string' || (typeof value == 'object' && 'language' in value))
    return renderCode(plugin, value)
  return plugin.docToHTML(value)
}

function renderCode(plugin: LSPPlugin, code: lsp.MarkedString) {
  if (typeof code == 'string') return plugin.docToHTML(code, 'markdown')
  let { language, value } = code
  let lang =
    plugin.client.config.highlightLanguage && plugin.client.config.highlightLanguage(language || '')
  if (!lang) {
    let viewLang = plugin.view.state.facet(languageFacet)
    if (viewLang && (!language || viewLang.name == language)) lang = viewLang
  }
  if (!lang) return escHTML(value)
  let result = ''
  highlightCode(
    value,
    lang.parser.parse(value),
    { style: tags => highlightingFor(plugin.view.state, tags) },
    (text, cls) => {
      result += cls ? `<span class="${cls}">${escHTML(text)}</span>` : escHTML(text)
    },
    () => {
      result += '<br>'
    }
  )
  return result
}
