import { mainRange, type EditorView, type Update } from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { OpenDocument } from './documents'
import { Popup } from './popup'
import type { PopupRenderers } from './details'
import { positionOf } from './positions'

const TRIGGER_CHARACTER = 2
const CONTENT_CHANGE = 3
const INVOKED = 1
/** Moving the caret asks again after a pause, as the parameter may be another one. */
const DELAY = 120

/** Shows the parameters of the call that the caret is in. */
export class SignatureHelp {
  private readonly popup: Popup
  private call: Call<'textDocument/signatureHelp'> | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private shown: lsp.SignatureHelp | null = null
  private active = 0
  private revision = 0
  private readonly unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly renderMarkup: (content: string | lsp.MarkupContent) => Promise<HTMLElement>,
    private readonly renderSignature?: PopupRenderers['renderSignature']
  ) {
    this.popup = new Popup(view, 'salp-signature')
    this.unsubscribe = view.model.subscribe(this.updated)
  }

  dispose(): void {
    this.close()
    this.unsubscribe()
    this.popup.dispose()
  }

  open(): void {
    this.ask({ triggerKind: INVOKED, isRetrigger: false })
  }

  /** Returns whether there was something to close. */
  close(): boolean {
    this.cancelPending()
    const wasShown = !!this.shown
    this.shown = null
    this.popup.hide()
    return wasShown
  }

  onTyped(text: string): void {
    const provider = this.connection.capabilities?.signatureHelpProvider
    if (!provider) return
    const character = text.at(-1)!
    const isTrigger =
      provider.triggerCharacters?.includes(character) ||
      (this.shown && provider.retriggerCharacters?.includes(character))
    if (!isTrigger) return
    this.ask({
      triggerKind: TRIGGER_CHARACTER,
      triggerCharacter: character,
      isRetrigger: !!this.shown,
      activeSignatureHelp: this.shown ?? undefined
    })
  }

  /** Goes to another form of the call. */
  onKey({ key, altKey }: KeyboardEvent): boolean {
    const count = this.shown?.signatures.length ?? 0
    if (key === 'Escape') return this.close()
    if (!altKey || count < 2 || (key !== 'ArrowDown' && key !== 'ArrowUp')) return false
    this.active = (this.active + (key === 'ArrowDown' ? 1 : count - 1)) % count
    void this.render()
    return true
  }

  /** Invalidate both the server answer and any documentation still being rendered. */
  private cancelPending(): void {
    this.revision++
    clearTimeout(this.timer)
    this.timer = undefined
    this.call?.cancel()
    this.call = null
  }

  private readonly updated = (_: Update): void => {
    if (!this.shown && !this.call && this.timer === undefined) return
    this.cancelPending()
    this.timer = setTimeout(() => {
      this.ask({
        triggerKind: CONTENT_CHANGE,
        isRetrigger: !!this.shown,
        activeSignatureHelp: this.shown ?? undefined
      })
    }, DELAY)
  }

  private ask(context: lsp.SignatureHelpContext): void {
    this.cancelPending()
    const { text, selection } = this.view.model
    const { head } = mainRange(selection)
    const call = this.connection.request('textDocument/signatureHelp', {
      textDocument: { uri: this.file.uri },
      position: positionOf(text, head),
      context
    })
    this.call = call
    void call.orUndefined().then(answer => {
      if (this.call !== call) return
      this.call = null
      if (!answer?.signatures.length) return this.close()
      const keepsActive = this.shown && context.triggerKind === CONTENT_CHANGE
      if (!keepsActive || this.active >= answer.signatures.length)
        this.active = Math.max(
          0,
          Math.min(answer.activeSignature ?? 0, answer.signatures.length - 1)
        )
      this.shown = answer
      void this.render()
    })
  }

  private async render(): Promise<void> {
    const revision = ++this.revision
    const { active, renderSignature } = this
    const { signatures, activeParameter } = this.shown!
    const signature = signatures[active]!
    const parameter = signature.parameters?.[signature.activeParameter ?? activeParameter ?? 0]
    const documentation = parameter?.documentation ?? signature.documentation
    const [{ signatureHeader }, docs] = await Promise.all([
      import('./details'),
      documentation && this.renderMarkup(documentation)
    ])
    if (revision !== this.revision) return
    const header = signatureHeader(
      signature.label,
      parameter?.label,
      active,
      signatures.length,
      renderSignature
    )
    this.popup.showParts(
      mainRange(this.view.model.selection).head,
      docs ? [header, docs] : [header]
    )
  }
}
