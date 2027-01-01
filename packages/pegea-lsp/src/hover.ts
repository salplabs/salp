import { wordAt, type EditorView } from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { FileDiagnostics } from './diagnostics'
import type { OpenDocument } from './documents'
import { Popup, type PopupPlaces } from './popup'
import { offsetOf, textAt } from './positions'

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
  /** Used if the server says nothing. */
  readonly markdown?: string
  /** Shown in the explanation, below its heading. */
  readonly media?: HTMLElement
}

export interface HoverHost {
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
  readonly parts: readonly HTMLElement[]
}

/** Knows something about positions in the text. */
export interface HoverSource {
  ask(position: number): Promise<Explanation | null>
  /** The last answer is not needed any more. */
  cancel?(): void
}

/** What the pointer moves over. */
export interface HoverSurface extends PopupPlaces {
  readonly canvas: HTMLElement
  readonly scrollTop: number
  readonly scrollLeft: number
  /** What is under the pointer, or null if nobody could explain it. */
  positionAt(event: PointerEvent): number | null
  /** Called when what was explained may not be true any more. */
  onChanged(listener: () => void): () => void
}

export function textSurface(view: EditorView): HoverSurface {
  const { dom, canvas } = view
  return {
    dom,
    canvas,
    get scrollTop() {
      return view.scrollTop
    },
    get scrollLeft() {
      return view.scrollLeft
    },
    boxOf: position => view.boxOf(position),
    onRendered: listener => view.onRendered(listener),
    requestRender: () => view.requestRender(),
    positionAt: event => textAt(view, event),
    onChanged: listener =>
      view.model.subscribe(({ changes }) => {
        if (changes.length) listener()
      })
  }
}

/** Explains what the pointer rests on. */
export class Hover {
  readonly #popup: Popup
  #timer: ReturnType<typeof setTimeout> | undefined
  #leaving: ReturnType<typeof setTimeout> | undefined
  #scrollTop = 0
  #scrollLeft = 0
  #pointer: PointerEvent | undefined
  /** How far the pointer was from the popup. */
  #distance = 0
  #movedAt = 0
  #from = 0
  #to = 0
  /** Which question is current. Answers to others are not needed any more. */
  #question = 0
  readonly #abort = new AbortController()
  readonly #unsubscribe: () => void

  constructor(
    private readonly view: HoverSurface,
    private readonly source: HoverSource
  ) {
    this.#popup = new Popup(view, 'pegea-hover')
    const options = { signal: this.#abort.signal }
    view.canvas.addEventListener('pointermove', this.#moved, { ...options, passive: true })
    view.canvas.addEventListener('pointerleave', this.#left, options)
    view.canvas.addEventListener('pointerdown', () => this.hide(), options)
    this.#popup.element.addEventListener('pointerenter', this.#entered, options)
    this.#popup.element.addEventListener('pointerleave', this.#left, options)
    const cleanups = [view.onRendered(this.#rendered), view.onChanged(() => this.hide())]
    this.#unsubscribe = () => cleanups.forEach(cleanup => cleanup())
  }

  dispose(): void {
    this.hide()
    this.#abort.abort()
    this.#unsubscribe()
    this.#popup.dispose()
  }

  hide(): void {
    this.#entered()
    this.source.cancel?.()
    this.#popup.hide()
  }

  /** Explains a position without a pointer, for a command. */
  async showAt(position: number): Promise<void> {
    this.hide()
    await this.#ask(position)
  }

  readonly #moved = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || event.buttons) return
    this.#pointer = event
    this.#movedAt = event.timeStamp
    if (this.#popup.isShown) this.#follow(event)
    // One timer for all moves. It checks how long ago the last one was.
    this.#timer ??= setTimeout(this.#rested, REST)
  }

  /** Closes the popup, unless the pointer is on what it explains or on its way to it. */
  #follow(event: PointerEvent): void {
    const { left, right, top, bottom } = this.#popup.element.getBoundingClientRect()
    const { clientX: x, clientY: y } = event
    const distance = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom))
    const isCloser = distance < this.#distance
    this.#distance = distance
    const position = this.view.positionAt(event)
    const isOver = position !== null && position >= this.#from && position <= this.#to
    if (isOver || isCloser) {
      clearTimeout(this.#leaving)
      this.#leaving = undefined
    }
    if (!isOver) this.#leaving ??= setTimeout(this.#gone, isCloser ? GRACE : JITTER)
  }

  /** The pointer may rest on something else by now, which is explained next. */
  readonly #gone = (): void => {
    this.#leaving = undefined
    this.#question++
    this.#popup.hide()
  }

  /**
   * Forgets the pointer and what it waits for. Whoever has reached the popup is done with the text
   * that lies on the way to it.
   */
  readonly #entered = (): void => {
    this.#question++
    clearTimeout(this.#timer)
    clearTimeout(this.#leaving)
    this.#timer = this.#leaving = this.#pointer = undefined
    this.#distance = 0
  }

  readonly #left = (event: PointerEvent): void => {
    const to = event.relatedTarget as Node | null
    if (this.#popup.element.contains(to)) return
    if (this.view.canvas.contains(to)) return
    if (!this.#popup.isShown) return this.hide()
    clearTimeout(this.#timer)
    this.#timer = this.#pointer = undefined
    this.#follow(event)
  }

  /** Other text is under the pointer now, although the pointer has not moved. */
  readonly #rendered = (): void => {
    const { view } = this
    const pointer = this.#pointer
    if (view.scrollTop === this.#scrollTop && view.scrollLeft === this.#scrollLeft) return
    this.#scrollTop = view.scrollTop
    this.#scrollLeft = view.scrollLeft
    if (!this.#popup.isShown && this.#timer === undefined && !pointer) return
    this.hide()
    if (!pointer) return
    this.#pointer = pointer
    this.#movedAt = performance.now()
    this.#timer = setTimeout(this.#rested, REST)
  }

  readonly #rested = (): void => {
    this.#timer = undefined
    const pointer = this.#pointer
    if (!pointer) return
    const left = REST - (performance.now() - this.#movedAt)
    if (left > 1) {
      this.#timer = setTimeout(this.#rested, left)
      return
    }
    const position = this.view.positionAt(pointer)
    if (this.#popup.isShown && position !== null && position >= this.#from && position <= this.#to)
      return
    this.hide()
    this.#pointer = pointer
    if (position !== null) void this.#ask(position)
  }

  async #ask(position: number): Promise<void> {
    const question = ++this.#question
    const found = await this.source.ask(position)
    if (!found?.parts.length || question !== this.#question) return
    this.#from = found.from
    this.#to = found.to
    this.#distance = Infinity
    this.#popup.explain(this.#from, true, ...found.parts)
  }
}

/** Joins what the server, its problems and the application say about a position. */
export class ServerHover implements HoverSource {
  #call: Call<'textDocument/hover'> | null = null

  constructor(
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly diagnostics: FileDiagnostics,
    private readonly host: HoverHost,
    private readonly hide: () => void
  ) {}

  cancel(): void {
    this.#call?.cancel()
    this.#call = null
  }

  async ask(position: number): Promise<Explanation | null> {
    const { text } = this.file.document
    const problems = this.diagnostics.at(position, position)
    const call = (this.#call = this.connection.capabilities?.hoverProvider
      ? this.connection.request('textDocument/hover', this.file.placeOf(position))
      : null)
    const [answer, sections = [], details] = await Promise.all([
      call?.orUndefined(),
      this.host.sections?.(position),
      problems.length ? import('./details') : undefined
    ])
    if (call !== this.#call) return null
    this.#call = null
    const own = await explainSections(sections, answer?.contents, content =>
      this.host.renderMarkup(content)
    )
    // What the application adds on top is about this moment. Problems come before the rest.
    const parts = own.elements
    for (const problem of problems)
      parts.push(details!.renderProblem(this.host, this.hide, problem))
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
): Promise<{ elements: HTMLElement[]; explanation: HTMLElement | undefined }> {
  const elements = sections.flatMap(({ element }) => element ?? [])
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
