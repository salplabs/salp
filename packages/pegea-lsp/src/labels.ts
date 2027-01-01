import { MarkBuffer, type EditorView, type Label, type LabelSet } from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import { AfterPause } from './afterPause'
import type { LspConnection } from './connection'
import { LONGEST_EXAMINED, type OpenDocument } from './documents'
import { offsetOf, rangeOf } from './positions'

const DELAY = 400

interface ServerLabel extends Label {
  /** How a color is written, or '' if that takes more than a line. */
  readonly written?: string
}

interface PlacedLabel {
  readonly position: number
  readonly label: ServerLabel
}

/** Asks for the hints and the colors of values that a file shows between the characters. */
export class ServerLabels {
  readonly #cleanups: (() => void)[] = []

  constructor(view: EditorView, file: OpenDocument, hints: LabelSet, connection: LspConnection) {
    const textDocument = { uri: file.uri }
    if (connection.capabilities?.inlayHintProvider) {
      const labels: PlacedLabel[] = []
      let left = 0
      let isCut = false
      const request = new AfterPause<lsp.InlayHint[] | null>(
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
          if (last) {
            setLabels(hints, labels)
            labels.length = 0
          }
          return last && isCut
        },
        view,
        LONGEST_EXAMINED
      )
      this.#cleanups.push(() => request.dispose())
    }
    if (connection.capabilities?.colorProvider) {
      const request = new AfterPause<lsp.ColorInformation[] | null>(
        file,
        DELAY,
        () => connection.request('textDocument/documentColor', { textDocument }),
        (text, colors) =>
          setLabels(
            file.swatches,
            (colors ?? []).map(({ color, range: { start, end } }) => {
              const position = offsetOf(text, start)
              const length = start.line === end.line ? end.character - start.character : 0
              const written = text.slice(position, position + length)
              return {
                position,
                label: {
                  text: '  ',
                  swatch: `#${hexOf(color)}`,
                  title: 'Pick a color',
                  written,
                  // The file keeps it, so it must not hold on to a view.
                  onClick: position => pickColor(file, connection, color, position, written)
                }
              }
            })
          ),
        undefined,
        LONGEST_EXAMINED
      )
      this.#cleanups.push(() => request.dispose())
    }
  }

  dispose(): void {
    for (const cleanup of this.#cleanups) cleanup()
  }
}

/** Lets the user choose another color for a value, unless an edit has changed it. */
function pickColor(
  file: OpenDocument,
  connection: LspConnection,
  color: lsp.Color,
  position: number,
  written: string
): void {
  const end = position + written.length
  if (!written || file.document.text.slice(position, end) !== written) return
  const input = document.createElement('input')
  input.type = 'color'
  input.value = `#${hexOf(color).slice(0, 6)}`
  input.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
  document.body.append(input)
  const { version } = file.document
  const done = () => input.remove()
  input.addEventListener('blur', done, { once: true })
  input.addEventListener(
    'change',
    () => {
      const picked = parseInt(input.value.slice(1), 16)
      const part = (shift: number) => ((picked >> shift) & 255) / 255
      done()
      if (file.document.version === version)
        void replaceColor(file, connection, position, end, {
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
async function replaceColor(
  file: OpenDocument,
  connection: LspConnection,
  from: number,
  to: number,
  color: lsp.Color
): Promise<void> {
  const { text } = file.document
  const answer = await connection
    .request('textDocument/colorPresentation', {
      textDocument: { uri: file.uri },
      color,
      range: rangeOf(text, from, to)
    })
    .orUndefined()
  const [presentation] = answer ?? []
  if (!presentation || file.document.text !== text) return
  const insert = text.create(presentation.textEdit?.newText ?? presentation.label)
  file.document.edit({ changes: [{ from, to, insert }] })
}

const places = new MarkBuffer()

/** The same labels as before change nothing, so that nobody draws again. */
function setLabels(set: LabelSet, labels: PlacedLabel[]): void {
  labels.sort((a, b) => a.position - b.position)
  const isKnown =
    labels.length === set.labels.length &&
    labels.every(({ label }, index) => isSame(label, set.labels[index]!))
  if (isKnown) {
    places.clear()
    for (const [index, { position }] of labels.entries()) places.push(position, position, index)
    set.replace(0, Infinity, places)
  } else
    set.setLabels(
      labels.map(({ position }) => position),
      labels.map(({ label }) => label)
    )
}

const isSame = (a: ServerLabel, b: ServerLabel): boolean =>
  a.text === b.text && a.title === b.title && a.swatch === b.swatch && a.written === b.written

const hexOf = ({ red, green, blue, alpha }: lsp.Color): string =>
  [red, green, blue, alpha]
    .map(part => Math.round(Math.min(1, Math.max(0, part)) * 255))
    .map(part => part.toString(16).padStart(2, '0'))
    .join('')
