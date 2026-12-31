import { LabelSet, type EditorView, type Label } from '@salplabs/pegea'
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
  private readonly cleanups: (() => void)[] = []

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection
  ) {
    const textDocument = { uri: file.uri }
    if (connection.capabilities?.inlayHintProvider) {
      const labels: { position: number; label: Label }[] = []
      let left = 0
      let isCut = false
      const hints = new AfterPause<lsp.InlayHint[] | null>(
        file,
        DELAY,
        (text, from, to) =>
          connection.request('textDocument/inlayHint', {
            textDocument,
            range: rangeOf(text, from, to)
          }),
        (text, answer, from, to, first, last) => {
          if (first) {
            labels.length = 0
            left = 65536
            isCut = false
          }
          // Prefer text on screen when the leading margin alone would exhaust the budget.
          const visible = view.visibleRange
          const dense = (answer?.length ?? 0) > 512
          if ((answer?.length ?? 0) > 4096) isCut = true
          for (let pass = 0; pass <= (dense ? 1 : 0); pass++)
            for (let i = 0; i < Math.min(4096, answer?.length ?? 0); i++) {
              const hint = answer![i]!
              if (labels.length >= 512 || left <= 1) {
                isCut = true
                break
              }
              const position = offsetOf(text, hint.position)
              if (
                position < from ||
                position > to ||
                (dense && Number(position < visible.from || position > visible.to) !== pass)
              )
                continue
              const { label, tooltip } = hint
              let value = ' '
              if (typeof label === 'string') value += label.slice(0, left - 1)
              else
                for (let j = 0; j < Math.min(label.length, 128); j++) {
                  const part = label[j]!
                  value += part.value.slice(0, left - value.length)
                  if (value.length >= left) break
                }
              left -= value.length
              const title = (typeof tooltip === 'string' ? tooltip : tooltip?.value)?.slice(0, left)
              left -= title?.length ?? 0
              labels.push({ position, label: { text: value, title } })
            }
          if (last && (labels.length || this.hints.length)) {
            setLabels(this.hints, labels)
            labels.length = 0
          }
          return last && isCut
        },
        view,
        LONGEST_EXAMINED
      )
      this.cleanups.push(view.showLabels(this.hints), () => hints.dispose())
    }
    if (connection.capabilities?.colorProvider) {
      const colors = new AfterPause<lsp.ColorInformation[] | null>(
        file,
        DELAY,
        () => connection.request('textDocument/documentColor', { textDocument }),
        (text, colors) => {
          if (!colors?.length && !this.swatches.length) return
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
        },
        undefined,
        LONGEST_EXAMINED
      )
      this.cleanups.push(view.showLabels(this.swatches), () => colors.dispose())
    }
  }

  dispose(): void {
    for (const cleanup of this.cleanups) cleanup()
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
