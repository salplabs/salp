import { LabelSet, type EditorView, type Label } from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import { AfterPause } from './afterPause'
import type { LspConnection } from './connection'
import type { OpenDocument } from './documents'
import { offsetOf, rangeOf } from './positions'

const DELAY = 400
/** Longer files have no labels, because the server would have to read all of it for them. */
export const LONGEST_EXAMINED = 4_000_000

/** Shows hints and the colors of values between the characters. */
export class ServerLabels {
  private readonly hints = new LabelSet()
  private readonly swatches = new LabelSet()
  private colors: readonly lsp.ColorInformation[] = []
  private readonly refresher: AfterPause
  private readonly cleanups: (() => void)[]

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection
  ) {
    this.cleanups = [view.showLabels(this.hints), view.showLabels(this.swatches)]
    this.refresher = new AfterPause(file, DELAY, () => {
      if (file.document.text.length > LONGEST_EXAMINED) return
      void this.askForHints()
      void this.askForColors()
    })
  }

  dispose(): void {
    this.refresher.dispose()
    for (const cleanup of this.cleanups) cleanup()
  }

  private async askForHints(): Promise<void> {
    const { connection, file } = this
    if (!connection.capabilities?.inlayHintProvider) return
    const { text } = file.document
    const call = connection.request('textDocument/inlayHint', {
      textDocument: { uri: file.uri },
      range: rangeOf(text, 0, text.length)
    })
    const hints = await this.refresher.latest(call)
    if (hints === undefined || (!hints?.length && !this.hints.length)) return
    setLabels(
      this.hints,
      (hints ?? []).map(({ position, label, tooltip }) => ({
        position: offsetOf(text, position),
        label: {
          text: ` ${typeof label === 'string' ? label : label.map(part => part.value).join('')}`,
          title: typeof tooltip === 'string' ? tooltip : tooltip?.value
        }
      }))
    )
  }

  private async askForColors(): Promise<void> {
    const { connection, file } = this
    if (!connection.capabilities?.colorProvider) return
    const { text } = file.document
    const call = connection.request('textDocument/documentColor', {
      textDocument: { uri: file.uri }
    })
    const colors = await this.refresher.latest(call)
    if (colors === undefined || (!colors?.length && !this.swatches.length)) return
    this.colors = colors ?? []
    setLabels(
      this.swatches,
      this.colors.map((information, index) => ({
        position: offsetOf(text, information.range.start),
        label: {
          text: '  ',
          swatch: `#${hexOf(information.color)}`,
          title: 'Pick a color',
          onClick: position => this.pick(index, position)
        }
      }))
    )
  }

  private pick(index: number, position: number): void {
    const { color, range } = this.colors[index]!
    const input = document.createElement('input')
    input.type = 'color'
    input.value = `#${hexOf(color).slice(0, 6)}`
    input.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
    document.body.append(input)
    // Its length stays the same while it moves, because an edit inside it asks for new colors.
    const { version } = this.file.document
    const length = range.end.character - range.start.character
    const done = () => input.remove()
    input.addEventListener('blur', done, { once: true })
    input.addEventListener(
      'change',
      () => {
        const picked = parseInt(input.value.slice(1), 16)
        const part = (shift: number) => ((picked >> shift) & 255) / 255
        done()
        if (this.file.document.version === version && range.start.line === range.end.line)
          void this.replace(position, position + length, {
            red: part(16),
            green: part(8),
            blue: part(0),
            alpha: color.alpha
          })
      },
      { once: true }
    )
    input.click()
  }

  /** Writes a color the way that the value there is written. */
  private async replace(from: number, to: number, color: lsp.Color): Promise<void> {
    const { file } = this
    const { model } = this.view
    const { text } = file.document
    const answer = await this.connection
      .request('textDocument/colorPresentation', {
        textDocument: { uri: file.uri },
        color,
        range: rangeOf(text, from, to)
      })
      .orUndefined()
    const [presentation] = answer ?? []
    if (!presentation || file.document.text !== text) return
    const insert = text.create(presentation.textEdit?.newText ?? presentation.label)
    model.edit({ changes: [{ from, to, insert }] })
  }
}

function setLabels(set: LabelSet, labels: { position: number; label: Label }[]): void {
  labels.sort((a, b) => a.position - b.position)
  set.setLabels(
    labels.map(({ position }) => position),
    labels.map(({ label }) => label)
  )
}

const hexOf = ({ red, green, blue, alpha }: lsp.Color): string =>
  [red, green, blue, alpha]
    .map(part => Math.round(Math.min(1, Math.max(0, part)) * 255))
    .map(part => part.toString(16).padStart(2, '0'))
    .join('')
