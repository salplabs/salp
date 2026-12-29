import {
  defineColor,
  defineMark,
  MarkBuffer,
  markData,
  MarkSet,
  markValue,
  paintOf,
  type EditorView
} from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { OpenDocument } from './documents'
import { LONGEST_EXAMINED } from './labels'
import { offsetOf } from './positions'

const LINK = defineMark({ paint: paintOf(defineColor('link')), place: 'under' })
const isMac = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform)
const isHeld = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey)

export interface LinkHost {
  openLink(target: string): void
  /** Shows a place in a file, or lets the user choose if there are several. */
  openLocations(locations: readonly lsp.Location[]): void
  findDefinition(position: number): Promise<readonly lsp.Location[]>
}

/** Opens links and definitions with a click while the command key is held. */
export class Links {
  private readonly marks = new MarkSet()
  private readonly found = new MarkBuffer()
  private links: readonly lsp.DocumentLink[] = []
  /** The version of the text whose links are known, or being asked for. */
  private askedVersion = -1
  private asked = Promise.resolve()
  private call: Call<'textDocument/documentLink'> | undefined
  /** Whether the last request got no answer, so that the next press of the key asks again. */
  private hasFailed = false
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
    const options = { signal: this.abort.signal }
    const { canvas, content } = view
    const show = (event: KeyboardEvent | MouseEvent) => this.show(isHeld(event))
    content.addEventListener('keydown', show, options)
    content.addEventListener('keyup', show, options)
    content.addEventListener('focusout', () => this.show(false), options)
    canvas.addEventListener('pointermove', show, options)
    canvas.addEventListener('pointerleave', () => this.show(false), options)
    canvas.addEventListener('mousedown', this.clicked, { ...options, capture: true })
  }

  dispose(): void {
    this.abort.abort()
    this.call?.cancel()
    this.show(false)
    this.untrack()
  }

  /** Asks for the links again, for example because the server has started. */
  refresh(): void {
    this.askedVersion = -1
  }

  /** Goes to where the name at a position comes from. Returns whether that is known. */
  async openDefinition(position: number): Promise<boolean> {
    const locations = await this.host.findDefinition(position)
    if (locations.length) this.host.openLocations(locations)
    return locations.length > 0
  }

  private show(isShown: boolean): void {
    if (isShown) {
      this.askOnce()
      this.hide ??= this.view.showMarks(this.marks)
    } else {
      this.hide?.()
      this.hide = undefined
      if (this.hasFailed) this.askedVersion = -1
    }
  }

  /** Few texts are ever clicked in, so the server only reads them for links once that is likely. */
  private askOnce(): void {
    const { version } = this.file.document
    if (version === this.askedVersion) return
    this.askedVersion = version
    this.asked = this.ask(version)
  }

  private readonly clicked = (event: MouseEvent): void => {
    if (!isHeld(event) || event.button !== 0 || event.altKey) return
    if (this.view.gutterPartAt(event.clientX)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    // The key may have been pressed while something else had the focus.
    this.askOnce()
    void this.follow(this.view.positionAt(event.clientX, event.clientY))
  }

  private async follow(position: number): Promise<void> {
    const { document } = this.file
    const { version } = document
    await this.asked
    if (document.version !== version || this.abort.signal.aborted) return
    this.found.clear()
    this.marks.collect(position, position, this.found)
    const target = this.found.length
      ? this.links[markData(this.found.value[0]!)]?.target
      : undefined
    if (target) this.host.openLink(target)
    else await this.openDefinition(position)
  }

  private async ask(version: number): Promise<void> {
    const { connection, file, marks, abort } = this
    const { text } = file.document
    this.call?.cancel()
    this.hasFailed = false
    if (!connection.capabilities?.documentLinkProvider || text.length > LONGEST_EXAMINED) return
    const call = connection.request('textDocument/documentLink', {
      textDocument: { uri: file.uri }
    })
    this.call = call
    const links = await call.orUndefined()
    if (this.call !== call) return
    this.call = undefined
    this.hasFailed = links === undefined
    if (abort.signal.aborted || file.document.version !== version) return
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
