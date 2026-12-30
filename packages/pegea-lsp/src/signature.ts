import { mainRange, type EditorView, type Update } from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { OpenDocument } from './documents'
import { Popup } from './popup'
import { positionOf } from './positions'

const TRIGGER_CHARACTER = 2
const CONTENT_CHANGE = 3
const INVOKED = 1
/** Moving the caret asks again after a pause, as the parameter may be another one. */
const DELAY = 120

/** Shows the parameters of the call that the caret is in. */
export class SignatureHelp {
  readonly #popup: Popup
  #call: Call<'textDocument/signatureHelp'> | null = null
  #timer: ReturnType<typeof setTimeout> | undefined
  #shown: lsp.SignatureHelp | null = null
  #active = 0
  readonly #unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly renderMarkup: (content: string | lsp.MarkupContent) => Promise<HTMLElement>
  ) {
    this.#popup = new Popup(view, 'salp-signature')
    this.#unsubscribe = view.model.subscribe(this.#updated)
  }

  dispose(): void {
    this.close()
    this.#unsubscribe()
    this.#popup.dispose()
  }

  open(): void {
    this.#ask({ triggerKind: INVOKED, isRetrigger: false })
  }

  /** Returns whether there was something to close. */
  close(): boolean {
    clearTimeout(this.#timer)
    this.#call?.cancel()
    const wasShown = !!this.#shown
    this.#call = this.#shown = null
    this.#popup.hide()
    return wasShown
  }

  onTyped(text: string): void {
    const provider = this.connection.capabilities?.signatureHelpProvider
    if (!provider) return
    const character = text.at(-1)!
    const isTrigger =
      provider.triggerCharacters?.includes(character) ||
      (this.#shown && provider.retriggerCharacters?.includes(character))
    if (!isTrigger) return
    this.#ask({
      triggerKind: TRIGGER_CHARACTER,
      triggerCharacter: character,
      isRetrigger: !!this.#shown,
      activeSignatureHelp: this.#shown ?? undefined
    })
  }

  /** Goes to another form of the call. */
  onKey({ key, altKey }: KeyboardEvent): boolean {
    const count = this.#shown?.signatures.length ?? 0
    if (key === 'Escape') return this.close()
    if (!altKey || count < 2 || (key !== 'ArrowDown' && key !== 'ArrowUp')) return false
    this.#active = (this.#active + (key === 'ArrowDown' ? 1 : count - 1)) % count
    void this.#render()
    return true
  }

  readonly #updated = (_: Update): void => {
    if (!this.#shown) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      if (this.#shown)
        this.#ask({
          triggerKind: CONTENT_CHANGE,
          isRetrigger: true,
          activeSignatureHelp: this.#shown
        })
    }, DELAY)
  }

  #ask(context: lsp.SignatureHelpContext): void {
    clearTimeout(this.#timer)
    this.#call?.cancel()
    const { text, selection } = this.view.model
    const { head } = mainRange(selection)
    const call = this.connection.request('textDocument/signatureHelp', {
      textDocument: { uri: this.file.uri },
      position: positionOf(text, head),
      context
    })
    this.#call = call
    void call.orUndefined().then(answer => {
      if (this.#call !== call) return
      this.#call = null
      if (!answer?.signatures.length) return this.close()
      const keepsActive = this.#shown && context.triggerKind === CONTENT_CHANGE
      if (!keepsActive || this.#active >= answer.signatures.length)
        this.#active = Math.min(answer.activeSignature ?? 0, answer.signatures.length - 1)
      this.#shown = answer
      void this.#render()
    })
  }

  async #render(): Promise<void> {
    const shown = this.#shown
    const active = this.#active
    const signature = shown!.signatures[active]!
    const parameter =
      signature.parameters?.[signature.activeParameter ?? shown!.activeParameter ?? 0]
    const element = document.createElement('div')
    const code = document.createElement('code')
    const { label } = signature
    const range =
      typeof parameter?.label === 'string'
        ? [label.indexOf(parameter.label), label.indexOf(parameter.label) + parameter.label.length]
        : parameter?.label
    if (range && range[0]! >= 0) {
      const strong = document.createElement('strong')
      strong.textContent = label.slice(range[0], range[1])
      code.append(label.slice(0, range[0]), strong, label.slice(range[1]))
    } else code.textContent = label
    element.append(code)
    const count = shown!.signatures.length
    if (count > 1) element.prepend(`${active + 1}/${count} `)
    const documentation = parameter?.documentation ?? signature.documentation
    const parts: HTMLElement[] = [element]
    if (documentation) parts.push(await this.renderMarkup(documentation))
    if (this.#shown !== shown || this.#active !== active) return
    for (const part of parts) part.classList.add('salp-popup-text')
    this.#popup.element.replaceChildren(...parts)
    this.#popup.show(mainRange(this.view.model.selection).head, true)
  }
}
