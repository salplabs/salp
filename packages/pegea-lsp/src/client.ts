import { LabelSet, type EditorDocument, type EditorView } from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import { Completion, type CompletionOptions } from './completion'
import { LspConnection, type ConnectionOptions, type Transport } from './connection'
import { Diagnostics, type FileDiagnostics } from './diagnostics'
import { renderDocumentation, type DocumentationHost } from './documentation'
import { LspDocuments, type OpenDocument } from './documents'
import { FileCommands, requestFormat, type FormatOptions } from './edits'
import { Hover, ServerHover, textSurface, type HoverHost } from './hover'
import type { Local } from './local'
import { attachLinks } from './links'
import { SemanticColors } from './semanticColors'
import { SignatureHelp } from './signature'
import { Snippets } from './snippet'

/** Where a name comes from, and which part of the text the name is, if the server says so. */
type FoundLocation = lsp.Location & Pick<lsp.LocationLink, 'originSelectionRange'>

/** What the application does for the features. */
export interface LanguageHost
  extends DocumentationHost, Omit<CompletionOptions, 'renderMarkup' | 'extra'> {
  openLink(target: string): void
}

/** What only one editor needs. */
export interface AttachOptions
  extends
    Pick<CompletionOptions, 'extra'>,
    Pick<HoverHost, 'sections' | 'quickFix' | 'openLocations'> {
  goToDefinition?(position: number): Promise<void>
  linkedEditing?: boolean
  onStarted?: () => () => void
}

/** A language server, the files it knows, and the editors that show them. */
export class LanguageClient {
  readonly connection: LspConnection
  readonly documents: LspDocuments
  readonly diagnostics: Diagnostics
  readonly #editors = new Set<LanguageFeatures>()

  constructor(
    options: ConnectionOptions,
    readonly host: LanguageHost
  ) {
    this.connection = new LspConnection({
      ...options,
      onNotification: (method, params) => {
        if (method === 'textDocument/publishDiagnostics')
          this.diagnostics.receive(params as lsp.PublishDiagnosticsParams)
        else options.onNotification?.(method, params)
      },
      onRequest: (method, params) => {
        if (method !== 'workspace/semanticTokens/refresh')
          return options.onRequest?.(method, params)
        for (const editor of this.#editors) editor.refreshColors()
        return null
      }
    })
    this.documents = new LspDocuments(this.connection)
    this.diagnostics = new Diagnostics(this.documents)
  }

  async connect(transport: Transport): Promise<void> {
    await this.connection.connect(transport)
    for (const editor of this.#editors) editor.start()
  }

  disconnect(): void {
    for (const editor of this.#editors) editor.stop()
    this.connection.disconnect()
    this.diagnostics.clear()
  }

  /** Opens the file of an editor for the server, and gives the editor everything it knows. */
  attach(
    view: EditorView,
    uri: string,
    languageId: string,
    options: AttachOptions
  ): LanguageFeatures {
    const file = this.documents.acquire(uri, languageId, view.model.document)
    const features = new LanguageFeatures(this, view, file, options, () => {
      this.#editors.delete(features)
      this.documents.release(file)
    })
    this.#editors.add(features)
    if (this.connection.isReady) features.start()
    return features
  }

  /** Opens a file without an editor, so that the server knows its text. */
  open(uri: string, languageId: string, document: EditorDocument): () => void {
    const file = this.documents.acquire(uri, languageId, document)
    let isOpen = true
    return () => {
      if (isOpen) this.documents.release(file)
      isOpen = false
    }
  }

  /** Where the name at a position comes from. */
  async findDefinition(
    file: OpenDocument,
    position: number,
    signal?: AbortSignal
  ): Promise<readonly FoundLocation[]> {
    if (signal?.aborted) return []
    const call = this.connection.request('textDocument/definition', file.placeOf(position))
    const answer = await call.orUndefined(signal)
    const list = answer ? (Array.isArray(answer) ? answer : [answer]) : []
    return list.map(found =>
      'targetUri' in found
        ? { ...found, uri: found.targetUri, range: found.targetSelectionRange }
        : found
    )
  }

  /** Formats an open file without an editor. Returns false if nothing was done. */
  async format(file: OpenDocument, options: FormatOptions): Promise<boolean> {
    const changes = await requestFormat(this.connection, file, options)
    return !!changes && file.document.edit({ changes })
  }
}

/** Everything that a language server adds to one editor. */
export class LanguageFeatures {
  readonly diagnostics: FileDiagnostics
  readonly commands: FileCommands
  readonly snippets: Snippets
  readonly completion: Completion
  readonly signature: SignatureHelp
  readonly hover: Hover
  readonly links: ReturnType<typeof attachLinks>
  readonly #hideProblems: () => void
  /** Only there while the server is. */
  private colors: SemanticColors | undefined
  local?: Local
  /** @internal */
  hints!: LabelSet
  #hideLabels: (() => void)[] = []
  #generation = 0

  constructor(
    private readonly client: LanguageClient,
    readonly view: EditorView,
    readonly file: OpenDocument,
    readonly options: AttachOptions,
    private readonly onDispose: () => void
  ) {
    const { connection, diagnostics, host } = client
    const problems = (this.diagnostics = diagnostics.of(file))
    const renderMarkup = (content: Parameters<typeof renderDocumentation>[0]) =>
      renderDocumentation(content, host)
    this.commands = new FileCommands(file, connection)
    this.snippets = new Snippets(view, file.uri)
    this.completion = new Completion(view, file, connection, this.snippets, {
      extra: options.extra,
      triggers: host.triggers,
      renderIcon: host.renderIcon,
      renderMarkup
    })
    this.signature = new SignatureHelp(view, file, connection, renderMarkup)
    const explanations = new ServerHover(
      file,
      connection,
      problems,
      {
        renderMarkup,
        sections: options.sections,
        quickFix: options.quickFix,
        confirmed: (from, to) => {
          const at = this.local?.fixAt ?? -1
          return from <= at && at <= to
        },
        openPage: url => host.openPage(url),
        openLocations: locations => options.openLocations(locations)
      },
      () => this.hover.hide()
    )
    this.hover = new Hover(textSurface(view), explanations)
    this.links = attachLinks(view, file, client, options)
    this.#hideProblems = view.showMarks(problems.marks)
    view.keyHandlers.push(this.#onKey)
    view.textHandlers.push(this.#onText)
    view.onTyped = this.#onTyped
  }

  /** @internal */
  start(): void {
    const { file, view } = this
    const { connection } = this.client
    this.stop()
    // They take up room, so what is known of them has to be there with the text.
    this.hints = file.hints.listeners.length ? new LabelSet() : file.hints
    this.#hideLabels = [view.showLabels(this.hints), view.showLabels(file.swatches)]
    const { semanticTokensProvider } = connection.capabilities!
    if (semanticTokensProvider)
      this.colors = new SemanticColors(
        view,
        file,
        connection,
        semanticTokensProvider.legend.tokenTypes
      )
    const n = this.#generation
    void import('./local').then(({ Local }) => {
      if (n === this.#generation) this.local = new Local(this, this.client)
    })
    this.links.refresh()
  }

  /** @internal */
  stop(): void {
    this.colors?.dispose()
    for (const hide of this.#hideLabels) hide()
    this.#generation++
    this.local?.dispose()
    this.colors = this.local = undefined
    this.completion.close()
    this.signature.close()
    this.hover.hide()
  }

  refreshColors(): void {
    this.colors?.refresh()
  }

  dispose(): void {
    this.stop()
    const { keyHandlers, textHandlers } = this.view
    keyHandlers.splice(keyHandlers.indexOf(this.#onKey), 1)
    textHandlers.splice(textHandlers.indexOf(this.#onText), 1)
    if (this.view.onTyped === this.#onTyped) this.view.onTyped = undefined
    for (const part of [this.completion, this.signature, this.hover, this.links, this.snippets])
      part.dispose()
    this.#hideProblems()
    this.onDispose()
  }

  readonly #onKey = (event: KeyboardEvent): boolean => {
    const { key } = event
    if (this.completion.onKey(event)) return true
    if (this.signature.onKey(event)) return true
    if (
      event.altKey &&
      (key === 'ArrowDown' || key === 'ArrowUp') &&
      this.snippets.choose(key === 'ArrowUp' ? -1 : 1)
    )
      return true
    if (key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey)
      return this.snippets.move(event.shiftKey ? -1 : 1)
    return key === 'Escape' && this.snippets.leave()
  }

  readonly #onText = (text: string): boolean => this.completion.onText(text)

  readonly #onTyped = (text: string): void => {
    this.completion.onTyped(text)
    this.signature.onTyped(text)
  }
}
