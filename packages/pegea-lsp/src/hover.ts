import { wordAt, type EditorView, type Update } from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { FileDiagnostics } from './diagnostics'
import type { OpenDocument } from './documents'
import { Popup, type PopupMount, type PopupPart } from './popup'
import type { PopupRenderers } from './details'
import { offsetOf, positionOf } from './positions'

/** How long the pointer has to rest. */
const REST = 300
/** How long the pointer may stop on its way to the popup. Any other way closes it. */
const GRACE = 300
/** A hand is not steady, so a single move the other way does not count yet. */
const JITTER = 80
/** Something that the application adds to what the server says. */
export interface HoverSection {
  readonly from: number
  readonly to: number
  /** Shown on its own, above everything else. */
  readonly element?: HTMLElement
  /** In place of an element, mount a view for the lifetime of the popup. */
  readonly mount?: PopupMount
  /** Used if the server says nothing. */
  readonly markdown?: string
  /** Shown in the explanation, below its heading. */
  readonly media?: HTMLElement
}

export interface HoverHost extends Pick<PopupRenderers, 'renderProblem'> {
  renderMarkup(content: lsp.Hover['contents']): Promise<HTMLElement>
  sections?(position: number): Promise<readonly HoverSection[]> | readonly HoverSection[]
  /** Offers to fix a problem. */
  confirmed?(from: number, to: number): boolean
  quickFix?(from: number, to: number): void
  openPage(url: string): void
  openLocations(locations: readonly lsp.Location[]): void
}

/** What a popup says about a part of the text. */
export interface Explanation {
  readonly from: number
  readonly to: number
  readonly parts: readonly PopupPart[]
}

/** Knows something about positions in the text. */
export interface HoverSource {
  ask(position: number): Promise<Explanation | null>
  /** The last answer is not needed any more. */
  cancel?(): void
}

/** Explains what the pointer rests on. */
export class Hover {
  private readonly popup: Popup
  private timer: ReturnType<typeof setTimeout> | undefined
  private leaving: ReturnType<typeof setTimeout> | undefined
  private scrollTop = 0
  private scrollLeft = 0
  private pointer: PointerEvent | undefined
  /** How far the pointer was from the popup. */
  private distance = 0
  private movedAt = 0
  private from = 0
  private to = 0
  /** Which question is current. Answers to others are not needed any more. */
  private question = 0
  private readonly abort = new AbortController()
  private readonly unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private readonly source: HoverSource
  ) {
    this.popup = new Popup(view, 'salp-hover')
    const options = { signal: this.abort.signal }
    view.canvas.addEventListener('pointermove', this.moved, { ...options, passive: true })
    view.canvas.addEventListener('pointerleave', this.left, options)
    view.canvas.addEventListener('pointerdown', () => this.hide(), options)
    this.popup.element.addEventListener('pointerenter', this.entered, options)
    this.popup.element.addEventListener('pointerleave', this.left, options)
    const cleanups = [
      view.onRendered(this.rendered),
      view.model.subscribe(({ changes }: Update) => {
        if (changes.length) this.hide()
      })
    ]
    this.unsubscribe = () => cleanups.forEach(cleanup => cleanup())
  }

  dispose(): void {
    this.hide()
    this.abort.abort()
    this.unsubscribe()
    this.popup.dispose()
  }

  hide(): void {
    this.question++
    clearTimeout(this.timer)
    clearTimeout(this.leaving)
    this.timer = this.leaving = this.pointer = undefined
    this.source.cancel?.()
    this.popup.hide()
  }

  /** Explains a position without a pointer, for a command. */
  async showAt(position: number): Promise<void> {
    this.hide()
    await this.ask(position)
  }

  private readonly moved = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || event.buttons) return
    this.pointer = event
    this.movedAt = event.timeStamp
    if (this.popup.isShown) this.follow(event)
    // One timer for all moves. It checks how long ago the last one was.
    this.timer ??= setTimeout(this.rested, REST)
  }

  /** Closes the popup, unless the pointer is on what it explains or on its way to it. */
  private follow(event: PointerEvent): void {
    const { left, right, top, bottom } = this.popup.element.getBoundingClientRect()
    const { clientX: x, clientY: y } = event
    const distance = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom))
    const isCloser = distance < this.distance
    this.distance = distance
    const position = this.textAt(event)
    const isOver = position !== null && position >= this.from && position <= this.to
    if (isOver || isCloser) {
      clearTimeout(this.leaving)
      this.leaving = undefined
    }
    if (!isOver) this.leaving ??= setTimeout(this.gone, isCloser ? GRACE : JITTER)
  }

  /** The pointer may rest on something else by now, which is explained next. */
  private readonly gone = (): void => {
    this.leaving = undefined
    this.question++
    this.popup.hide()
  }

  /** The position in the text at a point, or null where there is none. */
  private textAt({ clientX, clientY }: PointerEvent): number | null {
    const { view } = this
    const position = view.positionAt(clientX, clientY)
    const box = view.boxOf(position)
    const isText = box && clientX <= box.left + view.charWidth && clientY <= box.bottom
    return isText && !view.gutterPartAt(clientX) ? position : null
  }

  /** Whoever has reached the popup is done with the text that lies on the way to it. */
  private readonly entered = (): void => {
    this.question++
    clearTimeout(this.timer)
    clearTimeout(this.leaving)
    this.timer = this.leaving = this.pointer = undefined
    this.distance = 0
  }

  private readonly left = (event: PointerEvent): void => {
    const to = event.relatedTarget as Node | null
    if (this.popup.element.contains(to)) return
    if (this.view.canvas.contains(to)) return
    if (!this.popup.isShown) return this.hide()
    clearTimeout(this.timer)
    this.timer = this.pointer = undefined
    this.follow(event)
  }

  /** Other text is under the pointer now, although the pointer has not moved. */
  private readonly rendered = (): void => {
    const { pointer, timer, view } = this
    if (view.scrollTop === this.scrollTop && view.scrollLeft === this.scrollLeft) return
    this.scrollTop = view.scrollTop
    this.scrollLeft = view.scrollLeft
    if (!this.popup.isShown && timer === undefined && !pointer) return
    this.hide()
    if (!pointer) return
    this.pointer = pointer
    this.movedAt = performance.now()
    this.timer = setTimeout(this.rested, REST)
  }

  private readonly rested = (): void => {
    this.timer = undefined
    const { pointer } = this
    if (!pointer) return
    const left = REST - (performance.now() - this.movedAt)
    if (left > 1) {
      this.timer = setTimeout(this.rested, left)
      return
    }
    const position = this.textAt(pointer)
    if (this.popup.isShown && position !== null && position >= this.from && position <= this.to)
      return
    this.hide()
    this.pointer = pointer
    if (position !== null) void this.ask(position)
  }

  private async ask(position: number): Promise<void> {
    const question = ++this.question
    const found = await this.source.ask(position)
    if (!found?.parts.length || question !== this.question) return
    this.from = found.from
    this.to = found.to
    this.distance = Infinity
    this.popup.showParts(this.from, found.parts)
  }
}

/** Joins what the server, its problems and the application say about a position. */
export class ServerHover implements HoverSource {
  private call: Call<'textDocument/hover'> | null = null

  constructor(
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly diagnostics: FileDiagnostics,
    private readonly host: HoverHost,
    private readonly hide: () => void
  ) {}

  cancel(): void {
    this.call?.cancel()
    this.call = null
  }

  async ask(position: number): Promise<Explanation | null> {
    const { text } = this.file.document
    const problems = this.diagnostics.at(position, position)
    const call = (this.call = this.connection.capabilities?.hoverProvider
      ? this.connection.request('textDocument/hover', {
          textDocument: { uri: this.file.uri },
          position: positionOf(text, position)
        })
      : null)
    const [answer, sections = []] = await Promise.all([
      call?.orUndefined(),
      this.host.sections?.(position)
    ])
    if (call !== this.call) return null
    this.call = null
    const own = await explainSections(sections, answer?.contents, content =>
      this.host.renderMarkup(content)
    )
    // What the application adds on top is about this moment. Problems come before the rest.
    const parts = own.elements
    if (problems.length) {
      const { problemPart } = await import('./details')
      for (const problem of problems) parts.push(problemPart(this.host, this.hide, problem))
    }
    if (own.explanation) parts.push(own.explanation)
    const range = answer?.range
    const from = range ? offsetOf(text, range.start) : Infinity
    const to = range ? offsetOf(text, range.end) : 0
    // A popup elsewhere would seem to explain something else.
    if (from <= position && position <= to) return { from, to, parts }
    const word = wordAt(text, position)
    const place = problems[0] ??
      sections[0] ?? {
        from: Math.min(word.anchor, word.head),
        to: Math.max(word.anchor, word.head)
      }
    return { from: place.from, to: place.to, parts }
  }
}

/** Only shows what the application knows, for an editor without a server. */
export function sectionHover({
  renderMarkup,
  sections
}: Pick<HoverHost, 'renderMarkup'> & Required<Pick<HoverHost, 'sections'>>): HoverSource {
  return {
    async ask(position) {
      const found = await sections(position)
      if (!found.length) return null
      const { elements, explanation } = await explainSections(found, undefined, renderMarkup)
      const [{ from, to }] = found as [HoverSection]
      return { from, to, parts: explanation ? [...elements, explanation] : elements }
    }
  }
}

async function explainSections(
  sections: readonly HoverSection[],
  answer: lsp.Hover['contents'] | undefined,
  renderMarkup: HoverHost['renderMarkup']
): Promise<{ elements: PopupPart[]; explanation: HTMLElement | undefined }> {
  const elements = sections.flatMap<PopupPart>(({ element, mount }) => mount ?? element ?? [])
  const contents = answer ?? sections.find(({ markdown }) => markdown)?.markdown
  let explanation = contents ? await renderMarkup(contents) : undefined
  for (const { media } of sections) {
    if (!media) continue
    explanation ??= document.createElement('div')
    const title = explanation.querySelector(':scope>h3')
    if (title) title.after(media)
    else explanation.prepend(media)
  }
  return { elements, explanation }
}
