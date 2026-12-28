import type { EditorView, Update } from '@salpland/code-editor'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { FileDiagnostics, Problem } from './diagnostics'
import type { OpenDocument } from './documents'
import { Popup } from './popup'
import { offsetOf, positionOf } from './positions'

/** How long the pointer has to rest. */
const REST = 300
const SEVERITIES = ['error', 'warning', 'info', 'hint']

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

/** Explains what the pointer rests on. */
export class Hover {
  private readonly popup: Popup
  private timer: ReturnType<typeof setTimeout> | undefined
  private pointer: PointerEvent | undefined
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
    this.popup.element.addEventListener('pointerleave', this.left, options)
    this.unsubscribe = view.model.subscribe(({ changes }: Update) => {
      if (changes.length) this.hide()
    })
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
    this.timer = this.pointer = undefined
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
    // One timer for all moves. It checks how long ago the last one was.
    this.timer ??= setTimeout(this.rested, REST)
  }

  private readonly left = (event: PointerEvent): void => {
    const to = event.relatedTarget as Node | null
    if (this.popup.element.contains(to)) return
    if (this.view.canvas.contains(to)) return
    this.hide()
  }

  private readonly rested = (): void => {
    this.timer = undefined
    const { pointer, view } = this
    if (!pointer) return
    const left = REST - (performance.now() - this.movedAt)
    if (left > 1) {
      this.timer = setTimeout(this.rested, left)
      return
    }
    const position = view.positionAt(pointer.clientX, pointer.clientY)
    if (this.popup.isShown && position >= this.from && position <= this.to) return
    this.hide()
    const box = view.boxOf(position)
    // Behind the end of a line there is nothing to explain.
    if (!box || pointer.clientX > box.left + view.charWidth || pointer.clientY > box.bottom) return
    if (view.gutterPartAt(pointer.clientX)) return
    void this.ask(position)
  }

  private async ask(position: number): Promise<void> {
    const question = ++this.question
    const found = await this.source.ask(position)
    if (!found?.parts.length || question !== this.question) return
    for (const part of found.parts) part.classList.add('salp-popup-text')
    this.from = found.from
    this.to = found.to
    this.popup.element.replaceChildren(...found.parts)
    this.popup.show(this.from, true)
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
      call?.orNull(),
      this.host.sections?.(position)
    ])
    if (call !== this.call) return null
    this.call = null
    const own = await explainSections(sections, answer?.contents, content =>
      this.host.renderMarkup(content)
    )
    // What the application adds on top is about this moment. Problems come before the rest.
    const parts = [
      ...own.elements,
      ...problems.map(problem => this.renderProblem(problem)),
      ...(own.explanation ? [own.explanation] : [])
    ]
    const range = answer?.range
    const place = problems[0] ?? sections[0]
    return {
      from: range ? offsetOf(text, range.start) : (place?.from ?? position),
      to: range ? offsetOf(text, range.end) : (place?.to ?? position),
      parts
    }
  }

  private renderProblem({ from, to, diagnostic }: Problem): HTMLElement {
    const { host } = this
    const { message, severity = 1, source, code, codeDescription, relatedInformation } = diagnostic
    const element = document.createElement('div')
    const add = (tag: string, text: string, className = '') => {
      const part = document.createElement(tag)
      part.textContent = text
      part.className = className
      element.append(part)
      return part
    }
    const dot = add('span', '', 'salp-popup-severity')
    dot.style.setProperty('--salp-popup-severity', `var(--salp-code-${SEVERITIES[severity - 1]!})`)
    add('span', typeof message === 'string' ? message : (message as { value: string }).value)
    const origin = [source, code].filter(part => part !== undefined).join(' · ')
    if (origin) add('span', ` ${origin}`, 'salp-popup-source')
    const { help } = (diagnostic.data ?? {}) as { help?: unknown }
    if (typeof help === 'string' && help.trim()) add('p', help)
    for (const { location, message: text } of relatedInformation ?? []) {
      const { uri, range } = location
      const name = decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1))
      const line = add('p', '')
      const button = document.createElement('button')
      button.textContent = `${name}:${range.start.line + 1}:${range.start.character + 1}`
      button.onclick = () => host.openLocations([location])
      line.append(button, ` ${text}`)
    }
    const href = codeDescription?.href
    if (href && /^https?:/i.test(href)) {
      element.append(' ')
      add('button', 'Documentation').onclick = () => host.openPage(href)
    }
    if (host.quickFix) {
      element.append(' ')
      add('button', 'Quick fix').onclick = () => {
        this.hide()
        host.quickFix!(from, to)
      }
    }
    return element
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
