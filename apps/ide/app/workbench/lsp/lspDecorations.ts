import { LSPPlugin, type LSPClient } from '@salpland/codemirror-lsp'
import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import type {
  Color,
  ColorInformation,
  ColorPresentation,
  InlayHint,
  Position as LspPosition
} from 'vscode-languageserver-protocol'
import { mapUnchangedRange } from './textReplacement'

/** Server decorations refresh this long after the last edit. */
const REFRESH_DELAY_MS = 400

type ColorRecord = { from: number; to: number; color: Color }
type DecorationState = { decorations: DecorationSet; colors: readonly ColorRecord[] }

const setDecorations = StateEffect.define<DecorationState>()

const decorationState = StateField.define<DecorationState>({
  create: () => ({ decorations: Decoration.none, colors: [] }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setDecorations)) return effect.value
    }
    if (!transaction.docChanged) return value
    return {
      decorations: value.decorations.map(transaction.changes),
      colors: value.colors
        .map(record => ({
          ...record,
          from: transaction.changes.mapPos(record.from, 1),
          to: transaction.changes.mapPos(record.to, -1)
        }))
        .filter(record => record.to > record.from)
    }
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations)
})

class InlayHintWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly tooltip: string | undefined
  ) {
    super()
  }

  override eq(other: InlayHintWidget) {
    return other.label === this.label && other.tooltip === this.tooltip
  }

  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-salp-inlay-hint'
    span.textContent = this.label
    if (this.tooltip) span.title = this.tooltip
    return span
  }

  override ignoreEvent() {
    return false
  }
}

function cssColor(color: Color) {
  const channel = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255)
  return `rgba(${channel(color.red)}, ${channel(color.green)}, ${channel(color.blue)}, ${color.alpha})`
}

function hexColor(color: Color) {
  const channel = (value: number) =>
    Math.round(Math.min(1, Math.max(0, value)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${channel(color.red)}${channel(color.green)}${channel(color.blue)}`
}

class ColorSwatchWidget extends WidgetType {
  constructor(readonly color: Color) {
    super()
  }

  override eq(other: ColorSwatchWidget) {
    return cssColor(other.color) === cssColor(this.color)
  }

  toDOM(view: EditorView) {
    const swatch = document.createElement('span')
    swatch.className = 'cm-salp-color-swatch'
    swatch.style.backgroundColor = cssColor(this.color)
    swatch.title = 'Pick a color'
    swatch.setAttribute('role', 'button')
    swatch.setAttribute('aria-label', `Color ${hexColor(this.color)}, pick another`)
    swatch.addEventListener('mousedown', event => event.preventDefault())
    swatch.addEventListener('click', event => {
      event.preventDefault()
      pickColor(view, view.posAtDOM(swatch), this.color)
    })
    return swatch
  }

  override ignoreEvent() {
    return true
  }
}

/** Open the browser color picker and write the result in the value's format. */
function pickColor(view: EditorView, position: number, current: Color) {
  const input = document.createElement('input')
  input.type = 'color'
  input.value = hexColor(current)
  input.style.position = 'fixed'
  input.style.opacity = '0'
  input.style.pointerEvents = 'none'
  document.body.appendChild(input)
  const cleanup = () => input.remove()
  input.addEventListener(
    'change',
    () => {
      const hex = input.value
      cleanup()
      const record = view.state
        .field(decorationState, false)
        ?.colors.find(candidate => candidate.from === position)
      const plugin = LSPPlugin.get(view)
      if (!record || !plugin) return
      const color: Color = {
        red: Number.parseInt(hex.slice(1, 3), 16) / 255,
        green: Number.parseInt(hex.slice(3, 5), 16) / 255,
        blue: Number.parseInt(hex.slice(5, 7), 16) / 255,
        alpha: current.alpha
      }
      void applyColor(view, plugin, record, color)
    },
    { once: true }
  )
  input.addEventListener('blur', cleanup, { once: true })
  input.click()
}

async function applyColor(view: EditorView, plugin: LSPPlugin, record: ColorRecord, color: Color) {
  plugin.client.sync()
  const range = { start: plugin.toPosition(record.from), end: plugin.toPosition(record.to) }
  try {
    await plugin.client.withMapping(async mapping => {
      const presentations = await plugin.client.request<
        { textDocument: { uri: string }; color: Color; range: typeof range },
        ColorPresentation[] | null
      >('textDocument/colorPresentation', { textDocument: { uri: plugin.uri }, color, range })
      const presentation = presentations?.[0]
      if (!presentation || LSPPlugin.get(view) !== plugin) return
      const changes = mapping.getMapping(plugin.uri)
      if (!changes) return
      const target = mapUnchangedRange(changes, record.from, record.to)
      if (!target) return
      view.dispatch({
        changes: {
          ...target,
          insert: presentation.textEdit?.newText ?? presentation.label
        },
        userEvent: 'input.color'
      })
    })
  } catch (error) {
    plugin.reportError('Color presentation failed', error, { nonBlocking: true })
  }
}

function offset(view: EditorView, plugin: LSPPlugin, position: LspPosition) {
  const value = plugin.fromPosition(position)
  return Math.max(0, Math.min(view.state.doc.length, value))
}

function buildState(
  view: EditorView,
  plugin: LSPPlugin,
  hints: readonly InlayHint[],
  colors: readonly ColorInformation[]
): DecorationState {
  const ranges: Range<Decoration>[] = []
  for (const hint of hints) {
    const label =
      typeof hint.label === 'string' ? hint.label : hint.label.map(part => part.value).join('')
    const tooltip = typeof hint.tooltip === 'string' ? hint.tooltip : hint.tooltip?.value
    ranges.push(
      Decoration.widget({ widget: new InlayHintWidget(label, tooltip), side: 1 }).range(
        offset(view, plugin, hint.position)
      )
    )
  }
  const records: ColorRecord[] = []
  for (const information of colors) {
    const from = offset(view, plugin, information.range.start)
    const to = offset(view, plugin, information.range.end)
    if (to <= from) continue
    records.push({ from, to, color: information.color })
    ranges.push(
      Decoration.widget({ widget: new ColorSwatchWidget(information.color), side: -1 }).range(from)
    )
  }
  return { decorations: Decoration.set(ranges, true), colors: records }
}

const decorationPlugin = ViewPlugin.fromClass(
  class {
    private generation = 0
    private timer: ReturnType<typeof setTimeout> | null = null
    private destroyed = false
    private requests: Array<{ client: LSPClient; params: object }> = []

    constructor(readonly view: EditorView) {
      this.schedule(0)
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.schedule(REFRESH_DELAY_MS)
    }

    private schedule(delay: number) {
      this.generation++
      this.cancel()
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.timer = null
        void this.refresh()
      }, delay)
    }

    private cancel() {
      for (const request of this.requests) request.client.cancelRequest(request.params)
      this.requests = []
    }

    private async refresh() {
      const plugin = LSPPlugin.get(this.view)
      if (!plugin || this.destroyed) return
      const generation = ++this.generation
      const current = () =>
        !this.destroyed && generation === this.generation && LSPPlugin.get(this.view) === plugin
      try {
        await plugin.client.initializing
        if (!current()) return
        const capabilities = plugin.client.serverCapabilities
        if (!capabilities?.inlayHintProvider && !capabilities?.colorProvider) return
        plugin.client.sync()
        const textDocument = { uri: plugin.uri }
        const hintParams = {
          textDocument,
          range: {
            start: { line: 0, character: 0 },
            end: plugin.toPosition(this.view.state.doc.length)
          }
        }
        const colorParams = { textDocument }
        this.requests = [
          ...(capabilities.inlayHintProvider
            ? [{ client: plugin.client, params: hintParams }]
            : []),
          ...(capabilities.colorProvider ? [{ client: plugin.client, params: colorParams }] : [])
        ]
        const [hints, colors] = await Promise.all([
          capabilities.inlayHintProvider
            ? plugin.client.request<typeof hintParams, InlayHint[] | null>(
                'textDocument/inlayHint',
                hintParams
              )
            : Promise.resolve(null),
          capabilities.colorProvider
            ? plugin.client.request<typeof colorParams, ColorInformation[] | null>(
                'textDocument/documentColor',
                colorParams
              )
            : Promise.resolve(null)
        ])
        this.requests = []
        if (!current()) return
        this.view.dispatch({
          effects: setDecorations.of(buildState(this.view, plugin, hints ?? [], colors ?? []))
        })
      } catch (error) {
        if (current()) plugin.reportError('Inline decorations failed', error, { nonBlocking: true })
      }
    }

    destroy() {
      this.destroyed = true
      this.generation++
      this.cancel()
      if (this.timer !== null) clearTimeout(this.timer)
    }
  }
)

const decorationTheme = EditorView.baseTheme({
  '.cm-salp-inlay-hint': {
    marginLeft: '0.5em',
    padding: '0 0.3em',
    borderRadius: '3px',
    fontSize: '0.85em',
    opacity: '0.65',
    backgroundColor: 'rgba(127, 127, 127, 0.15)',
    fontStyle: 'italic'
  },
  '.cm-salp-color-swatch': {
    display: 'inline-block',
    width: '0.8em',
    height: '0.8em',
    marginRight: '0.25em',
    verticalAlign: 'middle',
    borderRadius: '2px',
    border: '1px solid rgba(127, 127, 127, 0.6)',
    cursor: 'pointer'
  }
})

/** Translation inlay hints and color swatches from the language server. */
export function salpServerDecorations(): Extension {
  return [decorationState, decorationPlugin, decorationTheme]
}
