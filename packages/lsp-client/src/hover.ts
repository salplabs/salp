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
  /** Used if the server says nothing. */
  readonly markdown?: string
  readonly media?: HTMLElement
}

export interface HoverHost {
  renderMarkup(content: lsp.Hover['contents']): Promise<HTMLElement>
  sections?(position: number): Promise<HoverSection | null> | HoverSection | null
  /** Offers to fix a problem. */
  quickFix?(from: number, to: number): void
  openPage(url: string): void
  openLocations(locations: readonly lsp.Location[]): void
}

/** Explains what the pointer rests on. */
export class Hover {
  private readonly popup: Popup
  private call: Call<'textDocument/hover'> | null = null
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
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly diagnostics: FileDiagnostics,
    private readonly host: HoverHost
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
    this.call?.cancel()
    this.call = null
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
    const { text } = this.file.document
    const problems = this.diagnostics.at(position, position)
    this.call = this.connection.capabilities?.hoverProvider
      ? this.connection.request('textDocument/hover', {
          textDocument: { uri: this.file.uri },
          position: positionOf(text, position)
        })
      : null
    const [answer, section] = await Promise.all([
      this.call?.orNull(),
      this.host.sections?.(position)
    ])
    if (question !== this.question) return
    this.call = null
    const contents = answer?.contents ?? section?.markdown
    const explanation = contents ? await this.host.renderMarkup(contents) : undefined
    if (question !== this.question) return
    if (section?.media) {
      const parent = explanation ?? document.createElement('div')
      const title = parent.querySelector(':scope>h3')
      if (title) title.after(section.media)
      else parent.prepend(section.media)
    }
    const parts = problems.map(problem => this.renderProblem(problem))
    if (explanation) parts.push(explanation)
    if (!parts.length) return
    for (const part of parts) part.classList.add('salp-popup-text')
    const range = answer?.range
    const [first] = problems
    this.from = range ? offsetOf(text, range.start) : (first?.from ?? section?.from ?? position)
    this.to = range ? offsetOf(text, range.end) : (first?.to ?? section?.to ?? position)
    this.popup.element.replaceChildren(...parts)
    this.popup.show(this.from, true)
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
