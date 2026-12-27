import { Annotation, ChangeSet, Text, Transaction, type TransactionSpec } from '@codemirror/state'
import { lintGutter } from '@codemirror/lint'
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view'
import {
  LSPClient,
  LSPPlugin,
  Workspace,
  type WorkspaceFile,
  findReferencesKeymap,
  foldingCapabilities,
  jumpToDefinitionKeymap,
  serverDiagnostics,
  signatureHelp
} from '@salpland/codemirror-lsp'
import {
  isSalpLspLanguage,
  lspLanguageIdFromPath,
  type LspLanguageId
} from '../codemirror/editorLanguage'
import type {
  Diagnostic as LspDiagnostic,
  Position as LspPosition
} from 'vscode-languageserver-protocol'
import { documentCardTheme } from '@salpland/ui/document-card'
import { openExternalUri } from '@salpland/ide-runtime/browser/shell'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { bundledLanguages, type ContributedLanguage } from '../../extensions/languages'
import { runSalpQuickFix, salpRenameKeymap } from './lspDocumentFeatures'
import { SCRATCH_DOCUMENT } from './scratchDocuments'
import { textReplacement } from './textReplacement'
import { mirroredEdit } from '../codemirror/editorAnnotations'

/** Headerless JSON-RPC transport used by the Salp CodeMirror LSP facade. */
export type LspTransport = {
  send: (message: string) => void
  subscribe: (handler: (value: string) => void) => void
  unsubscribe: (handler: (value: string) => void) => void
}

type IdeLspWorkspaceCallbacks = {
  /**
   * Definitions over the project layered on the selected vanilla release
   * (the session's `definitions` query), at project or `__vanilla__/` paths.
   * Asked when the session's own answer is empty, and first for a vanilla
   * file, which the session does not index.
   */
  layeredDefinitions?: (
    path: string,
    position: LspPosition
  ) => Promise<Array<{ path: string; range: import('vscode-languageserver-protocol').Range }>>
  /** Load an unopened project file for cross-file navigation. */
  loadFile?: (projectPath: string) => Promise<{ path: string; content: string } | null>
  /** Reveal / open a file URI in the IDE (preview tab). */
  displayFile?: (projectPath: string, content?: string) => Promise<void> | void
  /**
   * Open a file from a documentation link through the shell's file openers
   * (editor choice, tab groups, reuse). Positions are zero-based LSP positions.
   */
  openLocation?: (
    projectPath: string,
    position?: { line: number; character: number }
  ) => Promise<unknown> | void
  /** Apply a server workspace edit of `base` to a document model and mark dirty. */
  applyFileUpdate?: (projectPath: string, content: string, base: string) => Promise<void> | void
  /** Apply a server-requested file rename to disk and the document model. */
  renameFile?: (
    oldProjectPath: string,
    newProjectPath: string,
    content?: string
  ) => Promise<boolean> | boolean
  /** An ignored create succeeds without replacing the existing document. */
  createFile?: (
    projectPath: string,
    options?: { overwrite?: boolean; ignoreIfExists?: boolean }
  ) => Promise<boolean | 'ignored'> | boolean | 'ignored'
  deleteFile?: (
    projectPath: string,
    options?: { recursive?: boolean; ignoreIfNotExists?: boolean }
  ) => Promise<boolean> | boolean
  toProjectPath: (fileUri: string) => string | null
  toFileUri: (projectPath: string) => string
}

class IdeWorkspaceFile implements WorkspaceFile {
  version: number
  doc: Text
  /** Latest local source; `doc` remains the last version sent to the server. */
  currentDoc: Text
  private views = new Set<EditorView>()

  constructor(
    public uri: string,
    public languageId: string,
    version: number,
    doc: Text
  ) {
    this.version = version
    this.doc = doc
    this.currentDoc = doc
  }

  getView(main?: EditorView): EditorView | null {
    if (main && this.views.has(main)) {
      return main
    }
    return this.views.values().next().value ?? null
  }

  getViews(): readonly EditorView[] {
    return [...this.views]
  }

  addView(view: EditorView) {
    this.views.add(view)
  }

  removeView(view: EditorView) {
    this.views.delete(view)
  }

  hasViews() {
    return this.views.size > 0
  }
}

type WorkspaceFileUpdate = {
  file: WorkspaceFile
  prevDoc: Text
  changes: ChangeSet
}

/**
 * Multi-file CodeMirror LSP workspace backed by IDE document models.
 * Keeps LSP document versions separate from dirty/save state.
 */
export class IdeLspWorkspace extends Workspace {
  files: IdeWorkspaceFile[] = []
  private readonly versions = new Map<string, number>()
  private readonly retained = new Map<string, { languageId: string; doc: Text }>()
  private readonly pendingChanges = new Map<string, { prevDoc: Text; changes: ChangeSet }>()
  private readonly mirroredUpdate = Annotation.define<boolean>()
  private readonly externalFiles = new Set<string>()
  /** Opened by a request alone, such as Find References: no editor closes them. */
  private readonly requestedFiles = new Set<string>()

  constructor(
    client: LSPClient,
    private readonly callbacks: IdeLspWorkspaceCallbacks
  ) {
    super(client)
  }

  private languages: readonly ContributedLanguage[] = bundledLanguages
  private readonly languageListeners = new Set<() => void>()

  get contributedLanguages() {
    return this.languages
  }

  subscribeLanguages(listener: () => void): () => void {
    this.languageListeners.add(listener)
    return () => this.languageListeners.delete(listener)
  }

  setContributedLanguages(languages: readonly ContributedLanguage[]) {
    const previous = this.languages
    // The server sends the list again after reloads that changed nothing.
    if (JSON.stringify(previous) === JSON.stringify(languages)) return
    this.languages = languages
    // Only ids the old list derived from the path follow the new list; an
    // id an editor chose for its file stays.
    const derived = (path: string, id: string) =>
      lspLanguageIdFromPath(path, undefined, previous) === id
    for (const [uri, retained] of this.retained) {
      const path = this.callbacks.toProjectPath(uri)
      if (path && derived(path, retained.languageId)) {
        this.retained.set(uri, { ...retained, languageId: this.languageIdForPath(path) })
      }
    }
    const unsupported: string[] = []
    let synced = false
    for (const file of this.files) {
      const path = this.callbacks.toProjectPath(file.uri)
      if (!path || !derived(path, file.languageId)) continue
      const languageId = this.languageIdForPath(path)
      if (languageId === file.languageId) continue
      if (!isSalpLspLanguage(languageId, languages) && !this.externalFiles.has(file.uri)) {
        unsupported.push(file.uri)
        continue
      }
      // A retained or headless document can outlive any one editor view.
      // Reopen it with its current text and the new LSP language id.
      if (!synced) this.client.sync()
      synced = true
      this.client.didClose(file.uri)
      file.languageId = languageId
      file.doc = file.currentDoc
      file.version = this.nextVersion(file.uri)
      this.client.didOpen(file)
    }
    for (const listener of this.languageListeners) listener()
    for (const uri of unsupported) this.dropFile(uri)
  }

  languageIdForPath(path: string): LspLanguageId {
    return lspLanguageIdFromPath(path, undefined, this.languages)
  }

  private readonly publishedDiagnostics = new Map<string, readonly LspDiagnostic[]>()
  private readonly diagnosticListeners = new Set<(uri: string) => void>()

  /** Latest `publishDiagnostics` for a document, as the text editor shows them. */
  diagnosticsFor(uri: string): readonly LspDiagnostic[] {
    return this.publishedDiagnostics.get(uri) ?? []
  }

  /** Called with the URI whenever its diagnostics change; returns an unsubscribe. */
  onDiagnosticsChange(listener: (uri: string) => void): () => void {
    this.diagnosticListeners.add(listener)
    return () => this.diagnosticListeners.delete(listener)
  }

  recordDiagnostics(uri: string, diagnostics: readonly LspDiagnostic[]) {
    if (diagnostics.length) this.publishedDiagnostics.set(uri, diagnostics)
    else this.publishedDiagnostics.delete(uri)
    for (const listener of this.diagnosticListeners) listener(uri)
  }

  /** Resolve a server URI through the IDE's project mapping for tree actions. */
  toProjectPath(uri: string): string | null {
    return this.callbacks.toProjectPath(uri)
  }

  private nextVersion(uri: string): number {
    const next = (this.versions.get(uri) ?? -1) + 1
    this.versions.set(uri, next)
    return next
  }

  syncFiles(): readonly WorkspaceFileUpdate[] {
    const result: WorkspaceFileUpdate[] = []
    for (const file of this.files) {
      const pending = this.pendingChanges.get(file.uri)
      if (!pending) continue
      result.push({
        file,
        prevDoc: pending.prevDoc,
        changes: pending.changes
      })
      file.doc = file.currentDoc
      file.version = this.nextVersion(file.uri)
      this.pendingChanges.delete(file.uri)
      for (const view of file.getViews()) LSPPlugin.get(view)?.clear()
    }
    return result
  }

  /** Accept one CodeMirror transaction into the canonical URI document. */
  acceptViewUpdate(view: EditorView, update: ViewUpdate): void {
    if (update.transactions.some(transaction => transaction.annotation(this.mirroredUpdate))) return
    const plugin = LSPPlugin.get(view)
    if (!plugin) return
    const file = this.getFile(plugin.uri) as IdeWorkspaceFile | null
    if (!file) return

    const previous = file.currentDoc
    const changes = previous.eq(update.startState.doc)
      ? update.changes
      : ChangeSet.of(
          { from: 0, to: previous.length, insert: update.state.doc.toString() },
          previous.length
        )
    file.currentDoc = changes.apply(previous)
    const pending = this.pendingChanges.get(file.uri)
    this.pendingChanges.set(
      file.uri,
      pending
        ? { prevDoc: pending.prevDoc, changes: pending.changes.compose(changes) }
        : { prevDoc: previous, changes }
    )

    for (const other of file.getViews()) {
      if (other === view || other.state.doc.eq(file.currentDoc)) continue
      other.dispatch({
        changes: other.state.doc.eq(previous)
          ? changes
          : { from: 0, to: other.state.doc.length, insert: file.currentDoc },
        annotations: [
          this.mirroredUpdate.of(true),
          mirroredEdit.of(true),
          Transaction.addToHistory.of(false)
        ]
      })
    }
  }

  openFile(uri: string, languageId: string, view: EditorView): void {
    let file = this.getFile(uri) as IdeWorkspaceFile | null
    if (!file) {
      const retained = this.retained.get(uri)
      file = new IdeWorkspaceFile(
        uri,
        languageId || retained?.languageId || 'plaintext',
        this.nextVersion(uri),
        retained?.doc ?? view.state.doc
      )
      this.trackFile(file)
      this.retained.delete(uri)
      this.client.didOpen(file)
    }
    file.addView(view)
    this.requestedFiles.delete(uri)
    // Constructors run during a view update. Reconcile after it completes,
    // reading the latest source so a queued restore cannot overwrite an edit.
    queueMicrotask(() => {
      if (this.getFile(uri) !== file || !file.getViews().includes(view)) return
      const canonical = file.currentDoc
      if (!view.state.doc.eq(canonical)) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: canonical },
          annotations: [
            this.mirroredUpdate.of(true),
            mirroredEdit.of(true),
            Transaction.addToHistory.of(false)
          ]
        })
      }
      const plugin = LSPPlugin.get(view)
      if (!plugin || plugin.uri !== uri) return
      // A newly mounted view may already contain unsynchronized edits from
      // another view. Its mapping must still start at the server's version.
      plugin.syncedDoc = file.doc
      plugin.unsyncedChanges =
        this.pendingChanges.get(uri)?.changes ?? ChangeSet.empty(file.doc.length)
    })
  }

  /**
   * Open a source document for a non-CodeMirror editor. The same entry is
   * reused when CodeMirror later mounts, so the server never sees duplicate
   * didOpen/didClose lifecycles for one URI.
   */
  openExternalFile(uri: string, languageId: string, source: string): void {
    this.requestedFiles.delete(uri)
    let file = this.getFile(uri) as IdeWorkspaceFile | null
    if (!file) {
      file = new IdeWorkspaceFile(
        uri,
        languageId,
        this.nextVersion(uri),
        Text.of(source.split(/\r\n?|\n/))
      )
      this.trackFile(file)
      this.externalFiles.add(uri)
      this.client.didOpen(file)
      return
    }
    this.externalFiles.add(uri)
    // Existing external documents already have an authoritative update path.
    // Let it check equality without constructing a second full Text rope.
    this.updateExternalFile(uri, source)
  }

  /** Publish a non-CodeMirror source update through normal LSP didChange. */
  updateExternalFile(uri: string, source: string): void {
    const file = this.getFile(uri) as IdeWorkspaceFile | null
    if (!file || file.hasViews()) return
    const previous = file.currentDoc
    const normalized = source.indexOf('\r') < 0 ? source : source.replace(/\r\n?/g, '\n')
    // Replace only the span that differs, so the server receives the edit
    // rather than the whole document.
    const replacement = textReplacement(previous, normalized)
    if (!replacement) return
    const changes = ChangeSet.of(replacement, previous.length)
    file.currentDoc = changes.apply(previous)
    const pending = this.pendingChanges.get(uri)
    this.pendingChanges.set(
      uri,
      pending
        ? { prevDoc: pending.prevDoc, changes: pending.changes.compose(changes) }
        : { prevDoc: previous, changes }
    )
    this.client.sync()
  }

  /**
   * Mirror a document change made while no text view shows the file (for
   * example a visual editor committing to the document resource). The file
   * stays canonical for views that attach later, so it must not fall behind.
   */
  updateDetachedFile(projectPath: string, source: string): void {
    const uri = this.callbacks.toFileUri(projectPath)
    const file = this.getFile(uri) as IdeWorkspaceFile | null
    if (file) {
      if (!file.hasViews()) this.updateExternalFile(uri, source)
      return
    }
    const retained = this.retained.get(uri)
    if (retained) this.retained.set(uri, { ...retained, doc: Text.of(source.split(/\r\n?|\n/)) })
  }

  /**
   * Close what only a request had opened at a deleted path or in it. The server
   * keeps an open document whose file is deleted, and no tab is there to close.
   */
  dropRequestedFiles(projectPath: string): void {
    for (const uri of [...this.requestedFiles]) {
      const path = this.callbacks.toProjectPath(uri)
      if (path === projectPath || path?.startsWith(`${projectPath}/`)) this.dropFile(uri)
    }
  }

  /** Close a headless document while retaining it if a text view still owns it. */
  closeExternalFile(uri: string): void {
    this.externalFiles.delete(uri)
    const file = this.getFile(uri) as IdeWorkspaceFile | null
    if (!file || file.hasViews()) return
    this.untrackFile(uri)
    this.client.didClose(uri)
    this.pendingChanges.delete(uri)
  }

  closeFile(uri: string, view: EditorView): void {
    const file = this.getFile(uri) as IdeWorkspaceFile | null
    if (!file) {
      return
    }
    // Flush pending edits while the view is still attached, then keep the
    // server document open across tab switches / LSP compartment reattach.
    // Explicit dropFile() is what sends didClose.
    this.client.sync()
    file.removeView(view)
  }

  /** Explicitly drop a retained/open LSP document (tab closed). */
  dropFile(uri: string): void {
    if (this.untrackFile(uri)) this.client.didClose(uri)
    this.retained.delete(uri)
    this.versions.delete(uri)
    this.pendingChanges.delete(uri)
    this.externalFiles.delete(uri)
    this.requestedFiles.delete(uri)
  }

  override async requestFile(uri: string): Promise<WorkspaceFile | null> {
    const existing = this.getFile(uri)
    if (existing) {
      return existing
    }
    const path = this.callbacks.toProjectPath(uri)
    const retained = this.retained.get(uri)
    if (retained) {
      // `plaintext` is what an edit before any view knew to use.
      const file = new IdeWorkspaceFile(
        uri,
        path && retained.languageId === 'plaintext'
          ? this.languageIdForPath(path)
          : retained.languageId,
        this.nextVersion(uri),
        retained.doc
      )
      this.trackFile(file)
      this.retained.delete(uri)
      this.client.didOpen(file)
      return file
    }
    if (!path || !this.callbacks.loadFile) {
      return null
    }
    const loaded = await this.callbacks.loadFile(path)
    if (!loaded) {
      return null
    }
    // Another navigation or editor mount may have opened it during the load.
    const opened = this.getFile(uri)
    if (opened) return opened
    const languageId = this.languageIdForPath(loaded.path)
    const file = new IdeWorkspaceFile(
      uri,
      languageId,
      this.nextVersion(uri),
      Text.of(loaded.content.split(/\r\n?|\n/))
    )
    this.trackFile(file)
    this.requestedFiles.add(uri)
    this.client.didOpen(file)
    return file
  }

  private readonly fileUpdates = new Set<Promise<void>>()

  override updateFile(uri: string, update: TransactionSpec): void {
    const file = this.getFile(uri) as IdeWorkspaceFile | null
    const view = file?.getView()
    if (view) {
      view.dispatch(update)
      return
    }

    const path = this.callbacks.toProjectPath(uri)
    if (!path || !this.callbacks.applyFileUpdate) {
      return
    }

    const base = file?.currentDoc ?? this.retained.get(uri)?.doc ?? Text.empty
    let next = base
    let changes: ChangeSet | undefined
    if (update.changes) {
      changes =
        update.changes instanceof ChangeSet
          ? update.changes
          : ChangeSet.of(update.changes, base.length)
      next = changes.apply(base)
    }
    const content = next.toString()
    if (!file) {
      this.retained.set(uri, {
        languageId: this.retained.get(uri)?.languageId ?? 'plaintext',
        doc: next
      })
    }
    if (file && changes && !changes.empty) {
      file.currentDoc = next
      const pending = this.pendingChanges.get(uri)
      this.pendingChanges.set(
        uri,
        pending
          ? { prevDoc: pending.prevDoc, changes: pending.changes.compose(changes) }
          : { prevDoc: base, changes }
      )
      this.client.sync()
    }
    const applied = Promise.resolve(
      this.callbacks.applyFileUpdate(path, content, base.toString())
    ).finally(() => this.fileUpdates.delete(applied))
    this.fileUpdates.add(applied)
  }

  /** Wait until files without an editor hold the edits made to them. */
  async whenFilesUpdated(): Promise<void> {
    await Promise.all(this.fileUpdates)
  }

  /** Apply a resource rename from an LSP workspace edit. */
  async renameFile(oldUri: string, newUri: string): Promise<boolean> {
    const oldPath = this.callbacks.toProjectPath(oldUri)
    const newPath = this.callbacks.toProjectPath(newUri)
    if (!oldPath || !newPath || !this.callbacks.renameFile) {
      return false
    }
    const file = this.getFile(oldUri) as IdeWorkspaceFile | null
    const content = file?.currentDoc.toString()
    const applied = await this.callbacks.renameFile(oldPath, newPath, content)
    if (!applied) {
      return false
    }

    // The editor may already have dropped the old path while the file moved.
    if (file && this.getFile(oldUri) === file) {
      this.client.sync()
      // Resource operations replace the old open document identity with the
      // new one so later didChange notifications target the renamed file.
      this.client.didClose(oldUri)
      file.uri = newUri
      this.rekeyFile(oldUri, newUri)
      if (this.requestedFiles.delete(oldUri)) this.requestedFiles.add(newUri)
      this.versions.set(newUri, file.version)
      this.versions.delete(oldUri)
      this.client.didOpen(file)
    } else {
      const retained = this.retained.get(oldUri)
      if (retained) {
        this.retained.set(newUri, retained)
        this.retained.delete(oldUri)
      }
    }
    return true
  }

  async createFile(
    uri: string,
    options?: { overwrite?: boolean; ignoreIfExists?: boolean }
  ): Promise<boolean> {
    const path = this.callbacks.toProjectPath(uri)
    if (!path || !this.callbacks.createFile) return false
    const applied = await this.callbacks.createFile(path, options)
    if (!applied) return false
    if (applied === 'ignored') return true
    this.retained.set(uri, {
      languageId: this.languageIdForPath(path),
      doc: Text.empty
    })
    return true
  }

  async deleteFile(
    uri: string,
    options?: { recursive?: boolean; ignoreIfNotExists?: boolean }
  ): Promise<boolean> {
    const path = this.callbacks.toProjectPath(uri)
    if (!path || !this.callbacks.deleteFile) return false
    const applied = await this.callbacks.deleteFile(path, options)
    if (!applied) return false
    if (this.untrackFile(uri)) this.client.didClose(uri)
    this.retained.delete(uri)
    this.pendingChanges.delete(uri)
    this.versions.delete(uri)
    return true
  }

  /**
   * Bring a file in front of the user for definition, reference and diagnostic
   * jumps. With `openLocation` the shell's file openers decide the editor and
   * tab placement (so images open as images); the returned view exists only
   * when that editor is a text editor, and callers then place the cursor.
   */
  override async displayFile(uri: string, position?: LspPosition): Promise<EditorView | null> {
    const path = this.callbacks.toProjectPath(uri)
    if (!path) {
      return null
    }
    const existing = this.getFile(uri) as IdeWorkspaceFile | null
    if (this.callbacks.openLocation) {
      await this.callbacks.openLocation(path, position)
      return (this.getFile(uri) as IdeWorkspaceFile | null)?.getView() ?? null
    }
    if (existing?.getView()) {
      return existing.getView()
    }
    let content: string | undefined
    if (existing) {
      content = existing.currentDoc.toString()
    } else if (this.retained.has(uri)) {
      content = this.retained.get(uri)!.doc.toString()
    }
    await this.callbacks.displayFile?.(path, content)
    return (this.getFile(uri) as IdeWorkspaceFile | null)?.getView() ?? null
  }
}

const MAX_LSP_HTML_CHARS = 8_000

/** Strip risky markup from server Markdown HTML before rendering. */
export function sanitizeLspHtml(html: string): string {
  let cleaned = html
    // Drop whole script / style / iframe / object / embed / form / link / meta / base tags.
    .replace(/<\/?(?:script|style|iframe|object|embed|form|link|meta|base)[\s\S]*?>/gi, '')
    // Event handlers: quoted, unquoted, and without spaces after the attribute.
    .replace(/\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Dangerous URL schemes in href/src/action/formaction/xlink:href.
    .replace(
      /\s(?:href|src|action|formaction|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|[^\s>]*javascript:[^\s>]*)/gi,
      ''
    )
    .replace(/javascript:/gi, '')
    // Inline CSS expressions / url() data handlers.
    .replace(/\s+style\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')

  if (cleaned.length > MAX_LSP_HTML_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_LSP_HTML_CHARS)}…`
  }
  return cleaned
}

/** Documentation links leave the webview: the desktop app hands them to the OS default browser. */
async function openInSystemBrowser(url: string): Promise<void> {
  await openExternalUri(url)
}

type CreateIdeLspClientOptions = IdeLspWorkspaceCallbacks & {
  rootUri: string
  transport: LspTransport
  /** Receives `window/logMessage` notifications (debug-level messages are dropped). */
  onServerLog?: (level: 'info' | 'warning' | 'error', message: string) => void
  /** Receives every `textDocument/publishDiagnostics`, including closed files. */
  onDiagnostics?: (uri: string, diagnostics: readonly LspDiagnostic[]) => void
  /** Receives work-done progress the server reports, such as project indexing. */
  onProgress?: (token: string | number, value: LspWorkDoneProgress) => void
  /** The index took in a finished build, which can change what is unused. */
  onBuilt?: () => void
  /** Ask the server to analyze closed project files too (Problems panel). */
  workspaceDiagnostics?: boolean
  /** Opens web links from hovers and completion docs; defaults to the system browser. */
  openExternalLink?: (url: string) => void | Promise<void>
}

export type LspWorkDoneProgress = {
  kind: 'begin' | 'report' | 'end'
  title?: string
  message?: string
  percentage?: number
}

const logLevels = { 1: 'error', 2: 'warning', 3: 'info' } as const

/** LSP editor extensions (completion is attached per-editor via the LSP compartment). */
function ideLanguageServerExtensions(getWorkspace: () => IdeLspWorkspace | undefined) {
  return [
    keymap.of([...salpRenameKeymap, ...jumpToDefinitionKeymap, ...findReferencesKeymap]),
    signatureHelp(),
    foldingCapabilities,
    {
      clientCapabilities: {
        window: { workDoneProgress: true },
        workspace: { symbol: { resolveSupport: { properties: [] } } }
      }
    },
    // Underlines from the server plus gutter markers for VS Code-like scanning.
    serverDiagnostics({ quickFix: runSalpQuickFix }),
    lintGutter(),
    EditorView.updateListener.of(update => {
      if (update.docChanged) getWorkspace()?.acceptViewUpdate(update.view, update)
    })
  ]
}

export function createIdeLspClient(options: CreateIdeLspClientOptions): {
  client: LSPClient
  workspace: IdeLspWorkspace
} {
  const scratchRoot = options.toFileUri(SCRATCH_DOCUMENT) + '/'
  let workspace!: IdeLspWorkspace
  class IdeClient extends LSPClient {
    override async request<Params, Result>(method: string, params: Params): Promise<Result> {
      const layeredDefinitions = options.layeredDefinitions
      if (method !== 'textDocument/definition' || !layeredDefinitions)
        return super.request<Params, Result>(method, params)
      const input = params as { textDocument?: { uri?: string }; position?: LspPosition }
      const uri = input.textDocument?.uri
      const path = uri && options.toProjectPath(uri)
      const file = uri && (workspace.getFile(uri) as IdeWorkspaceFile | null)
      const position = input.position
      /** The layered answer, or null when it is empty or the document moved on. */
      const layered = async () => {
        if (!path || !file || !position) return null
        const source = file.currentDoc
        try {
          const locations = await layeredDefinitions(path, position)
          if (!locations.length || workspace.getFile(uri!) !== file || file.currentDoc !== source)
            return null
          return locations.map(location => ({
            uri: options.toFileUri(location.path),
            range: location.range
          })) as Result
        } catch {
          return null
        }
      }
      // The session indexes project files only; a vanilla file's references
      // resolve layered.
      if (path && parseVanillaResourcePath(path))
        return (await layered()) ?? super.request<Params, Result>(method, params)
      const result = await super.request<Params, Result>(method, params)
      if (result && (!Array.isArray(result) || result.length)) return result
      return (await layered()) ?? result
    }
  }
  const client = new IdeClient({
    rootUri: options.rootUri,
    // Desktop/web transports can queue behind diagnostics; give completions time.
    timeout: 12_000,
    extensions: ideLanguageServerExtensions(() => workspace),
    sanitizeHTML: sanitizeLspHtml,
    documentationTheme: documentCardTheme,
    openFileLink:
      options.openLocation &&
      ((uri, position) => {
        const path = options.toProjectPath(uri)
        if (path) return options.openLocation!(path, position) as Promise<void> | void
      }),
    openExternalLink: options.openExternalLink ?? openInSystemBrowser,
    initializationOptions: options.workspaceDiagnostics
      ? { workspaceDiagnostics: true }
      : undefined,
    notificationHandlers: {
      // Both fall through so the editor extensions still see the messages.
      'textDocument/publishDiagnostics': (
        _client,
        params: { uri?: unknown; diagnostics?: unknown }
      ) => {
        // The agent's schema lookups analyse a throwaway document; its findings belong to no one.
        if (typeof params?.uri === 'string' && params.uri.startsWith(scratchRoot)) return true
        if (typeof params?.uri === 'string' && Array.isArray(params.diagnostics)) {
          workspace?.recordDiagnostics(params.uri, params.diagnostics as LspDiagnostic[])
          options.onDiagnostics?.(params.uri, params.diagnostics as LspDiagnostic[])
        }
        return false
      },
      '$/progress': (_client, params: { token?: unknown; value?: unknown }) => {
        const value = params?.value as LspWorkDoneProgress | undefined
        const token = params?.token
        if (
          (typeof token === 'string' || typeof token === 'number') &&
          value &&
          typeof value.kind === 'string'
        ) {
          options.onProgress?.(token, value)
        }
        return true
      },
      'salp/languages': (
        _client,
        params: {
          languages?: ContributedLanguage[]
          errors?: { manifest: string; message: string }[]
        }
      ) => {
        if (Array.isArray(params?.languages)) workspace?.setContributedLanguages(params.languages)
        for (const failure of params?.errors ?? [])
          options.onServerLog?.('error', `${failure.manifest}: ${failure.message}`)
        return true
      },
      'salp/built': () => {
        options.onBuilt?.()
        return true
      },
      'window/logMessage': (_client, params: { type?: number; message?: unknown }) => {
        const level = logLevels[params?.type as keyof typeof logLevels]
        if (level && typeof params.message === 'string')
          options.onServerLog?.(level, params.message)
        // Fall through to the default handler, which also logs to the console.
        return false
      }
    },
    workspace: lspClient => {
      workspace = new IdeLspWorkspace(lspClient, options)
      return workspace
    }
  })
  client.connect(options.transport)
  return { client, workspace }
}

export function shouldAttachSalpLsp(
  path: string,
  languageId?: LspLanguageId,
  languages?: readonly ContributedLanguage[]
): boolean {
  const id = languageId ?? lspLanguageIdFromPath(path, undefined, languages)
  return isSalpLspLanguage(id, languages)
}
