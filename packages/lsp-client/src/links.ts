import {
  defineColor,
  defineMark,
  MarkBuffer,
  markData,
  MarkSet,
  markValue,
  paintOf,
  type EditorView
} from '@salpland/code-editor'
import type * as lsp from 'vscode-languageserver-protocol'
import { AfterPause } from './afterPause'
import type { LspConnection } from './connection'
import type { OpenDocument } from './documents'
import { LONGEST_EXAMINED } from './labels'
import { offsetOf, positionOf } from './positions'

const DELAY = 400
const LINK = defineMark({ paint: paintOf(defineColor('link')), place: 'under' })
const isMac = /Mac|iP(hone|ad|od)/.test(navigator.platform)
const isHeld = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey)

export interface LinkHost {
  openLink(target: string): void
  /** Shows a place in a file, or lets the user choose if there are several. */
  openLocations(locations: readonly lsp.Location[]): void
}

/** Opens links and definitions with a click while the command key is held. */
export class Links {
  private readonly marks = new MarkSet()
  private readonly found = new MarkBuffer()
  private links: readonly lsp.DocumentLink[] = []
  private readonly refresher: AfterPause
  private readonly untrack: () => void
  private readonly abort = new AbortController()
  private hide: (() => void) | undefined

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly host: LinkHost
  ) {
    this.untrack = file.document.track(this.marks)
    this.refresher = new AfterPause(file, DELAY, () => void this.ask())
    const options = { signal: this.abort.signal }
    const { canvas, content } = view
    const show = (event: KeyboardEvent | MouseEvent) => this.show(isHeld(event))
    content.addEventListener('keydown', show, options)
    content.addEventListener('keyup', show, options)
    content.addEventListener('blur', () => this.show(false), options)
    canvas.addEventListener('pointermove', show, options)
    canvas.addEventListener('pointerleave', () => this.show(false), options)
    canvas.addEventListener('mousedown', this.clicked, { ...options, capture: true })
  }

  dispose(): void {
    this.abort.abort()
    this.show(false)
    this.refresher.dispose()
    this.untrack()
  }

  /** Asks for the links again, for example because the server has started. */
  refresh(): void {
    this.refresher.schedule(0)
  }

  /** Goes to where the name at a position comes from. Returns whether that is known. */
  async openDefinition(position: number): Promise<boolean> {
    const { file, connection, host } = this
    const answer = await connection
      .request('textDocument/definition', {
        textDocument: { uri: file.uri },
        position: positionOf(file.document.text, position)
      })
      .orNull()
    const list = answer ? (Array.isArray(answer) ? answer : [answer]) : []
    if (!list.length) return false
    host.openLocations(
      list.map(found =>
        'targetUri' in found ? { uri: found.targetUri, range: found.targetSelectionRange } : found
      )
    )
    return true
  }

  private show(isShown: boolean): void {
    if (isShown) this.hide ??= this.view.showMarks(this.marks)
    else {
      this.hide?.()
      this.hide = undefined
    }
  }

  private readonly clicked = (event: MouseEvent): void => {
    if (!isHeld(event) || event.button !== 0 || event.altKey) return
    if (this.view.gutterPartAt(event.clientX)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const position = this.view.positionAt(event.clientX, event.clientY)
    this.found.clear()
    this.marks.collect(position, position, this.found)
    const target = this.found.length
      ? this.links[markData(this.found.value[0]!)]?.target
      : undefined
    if (target) this.host.openLink(target)
    else void this.openDefinition(position)
  }

  private async ask(): Promise<void> {
    const { connection, file, marks } = this
    const { text } = file.document
    if (!connection.capabilities?.documentLinkProvider || text.length > LONGEST_EXAMINED) return
    const call = connection.request('textDocument/documentLink', {
      textDocument: { uri: file.uri }
    })
    const links = await this.refresher.latest(call)
    if (links === undefined || (!links?.length && !marks.length)) return
    const sorted = (links ?? []).toSorted(
      ({ range: { start: a } }, { range: { start: b } }) =>
        a.line - b.line || a.character - b.character
    )
    this.links = sorted
    marks.set(
      sorted.map(({ range }) => offsetOf(text, range.start)),
      sorted.map(({ range }) => offsetOf(text, range.end)),
      sorted.map((_, index) => markValue(LINK, index))
    )
  }
}
