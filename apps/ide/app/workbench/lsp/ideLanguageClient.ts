import type { PeekLease } from '@salplabs/pegea/extensions/peek'
import type { EditorDocument } from '@salplabs/pegea'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'
import { openExternalUri } from '@salplabs/ide-runtime/browser/shell'
import { LANGUAGE_INITIALIZATION } from '@salplabs/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { LanguageClient, type DocumentationHost, type OpenDocument } from '@salplabs/pegea-lsp'
import { documentCardTheme } from '@salplabs/ui/document-card'
import type * as lsp from 'vscode-languageserver-protocol'
import {
  bundledLanguages,
  contributedLanguage,
  type ContributedLanguage
} from '../../extensions/languages'
import { isSalpLspLanguage, lspLanguageIdFromPath } from '../codeEditor/editorLanguage'
import { coloredCode } from '../codeEditor/languages'
import { SCRATCH_DOCUMENT } from './scratchDocuments'
import { WorkspaceEdits, type WorkspaceFiles } from './workspaceEdits'

export interface LanguageClientOptions extends WorkspaceFiles {
  readonly rootUri: string
  /**
   * Definitions in the project and in the vanilla release below it, which the server's own index
   * leaves out.
   */
  layeredDefinitions?(
    path: string,
    position: lsp.Position
  ): Promise<readonly { path: string; range: lsp.Range }[]>
  /** Shows a file in whichever editor fits it. */
  openLocation(path: string, position?: lsp.Position, inTab?: boolean): unknown
  acquirePeek?(path: string, content: string | undefined): PeekLease | null
  onServerLog?(level: 'info' | 'warning' | 'error', message: string): void
  /** Gets the problems of every file, also of those that are not open. */
  onDiagnostics?(uri: string, diagnostics: readonly lsp.Diagnostic[]): void
  /** What it got last for a file. Data that only fixes and help need may be missing. */
  knownProblems?(uri: string): readonly lsp.Diagnostic[] | undefined
  onProgress?(token: string | number, value: LspWorkDoneProgress): void
  /** The index took in a finished build, which can change what is unused. */
  onBuilt?(): void
  /** Gives the server the text of a file that it followed only through edits until now. */
  storeText?(path: string, text: string): void
}

export type LspWorkDoneProgress = {
  kind: 'begin' | 'report' | 'end'
  title?: string
  message?: string
  percentage?: number
}

/** A file that the server knows until its last tab closes, also while no editor shows it. */
interface HeldFile {
  readonly languageId: string
  readonly document: EditorDocument
  release(): void
}

const LOG_LEVELS: readonly ('' | 'error' | 'warning' | 'info')[] = ['', 'error', 'warning', 'info']
/** What stands for each kind of suggestion, by its number in the protocol. */
const COMPLETION_ICONS = ' Tƒƒƒ##{τ▣#••τKT•▣▣▣••{•Kτ'
const NONE: readonly lsp.Diagnostic[] = []

/** How texts of the server look, and what their links do outside of a project. */
export const DOCUMENTATION_HOST: DocumentationHost = {
  theme: documentCardTheme,
  openFile() {},
  openPage: url => void openExternalUri(url),
  highlight: coloredCode
}

/** The language server of a project, and what the IDE knows about its files. */
export class IdeLanguageClient extends LanguageClient {
  readonly edits: WorkspaceEdits
  private readonly held = new Map<string, HeldFile>()
  /** Held files whose text the server has to get once they close. */
  private readonly unstored = new Set<string>()
  private languages: readonly ContributedLanguage[] = bundledLanguages
  private readonly languageListeners = new Set<() => void>()

  constructor(readonly project: LanguageClientOptions) {
    super(
      {
        rootUri: project.rootUri,
        initializationOptions: LANGUAGE_INITIALIZATION,
        onNotification: (method, params) => this.notified(method, params),
        onRequest: method => (method === 'window/workDoneProgress/create' ? null : undefined),
        onError: (error, method) => project.onServerLog?.('warning', `${method}: ${error.message}`)
      },
      {
        ...DOCUMENTATION_HOST,
        openFile: (uri, position) => this.openFile(uri, position),
        openLink: target => this.openFile(target),
        triggers: id => contributedLanguage(id, this.languages)?.completionTriggers?.join('') ?? '',
        renderIcon: (element, kind) => {
          element.textContent = COMPLETION_ICONS[kind] ?? ''
        }
      }
    )
    this.edits = new WorkspaceEdits(this, project)
    const scratchRoot = `${project.toFileUri(SCRATCH_DOCUMENT)}/`
    this.diagnostics.subscribe((uri, items) => {
      // Schema questions examine texts that belong to no one.
      if (!uri.startsWith(scratchRoot)) project.onDiagnostics?.(uri, items)
    })
  }

  get contributedLanguages(): readonly ContributedLanguage[] {
    return this.languages
  }

  /** Called when files may have another language than before. */
  subscribeLanguages(listener: () => void): () => void {
    this.languageListeners.add(listener)
    return () => this.languageListeners.delete(listener)
  }

  setContributedLanguages(languages: readonly ContributedLanguage[]): void {
    const previous = this.languages
    // The server sends the list again after reloads that changed nothing.
    if (JSON.stringify(previous) === JSON.stringify(languages)) return
    this.languages = languages
    for (const [uri, { languageId, document }] of [...this.held]) {
      const path = this.project.toProjectPath(uri)
      // An id that an editor chose for its file stays.
      if (!path || lspLanguageIdFromPath(path, undefined, previous) !== languageId) continue
      const next = this.languageIdForPath(path)
      if (isSalpLspLanguage(next, languages)) this.hold(uri, next, document)
      else this.dropFile(uri)
    }
    for (const listener of this.languageListeners) listener()
  }

  languageIdForPath(path: string): string {
    return lspLanguageIdFromPath(path, undefined, this.languages)
  }

  /**
   * The problems of a file. The server examines a file again when it opens. What the project knew
   * before stands in for that, so nothing in a form moves when the answer comes.
   */
  problemsOf(uri: string): readonly lsp.Diagnostic[] {
    const file = this.documents.get(uri)
    const all = file && this.diagnostics.of(file).all
    return all ?? this.project.knownProblems?.(uri) ?? NONE
  }

  /** Keeps a file open also without a view, so the server has no work when the user returns. */
  hold(uri: string, languageId: string, document: EditorDocument): void {
    const known = this.held.get(uri)
    if (known?.document === document && known.languageId === languageId) return
    const release = this.open(uri, languageId, document)
    known?.release()
    this.held.set(uri, { languageId, document, release })
  }

  /** Lets go of a file whose last tab was closed. */
  dropFile(uri: string): void {
    const file = this.held.get(uri)
    if (!file) return
    this.held.delete(uri)
    if (this.unstored.delete(uri)) {
      const path = this.project.toProjectPath(uri)
      if (path) this.project.storeText?.(path, file.document.text.toString())
    }
    file.release()
  }

  /**
   * Whether the server gets every edit of a file anyway, so that nobody has to send all of its
   * text. Without it, each pause in typing would make the server read a large file from the start.
   */
  follows(uri: string): boolean {
    if (!this.held.has(uri)) return false
    this.unstored.add(uri)
    this.documents.flush()
    return true
  }

  /** The server got the text of the file, or the file is gone. */
  stored(uri: string): void {
    this.unstored.delete(uri)
  }

  /** Closing a tab must not put back a file the server just saw disappear. */
  storedOutside({ paths, everything }: OutsideChanges): void {
    if (everything) return this.unstored.clear()
    for (const path of paths) {
      if (!this.unstored.size) break
      this.stored(this.project.toFileUri(path))
    }
  }

  override async findDefinition(
    file: OpenDocument,
    position: number,
    signal?: AbortSignal
  ): Promise<readonly lsp.Location[]> {
    const path = this.project.toProjectPath(file.uri)
    // The server indexes the project only.
    if (path && parseVanillaResourcePath(path)) {
      const layered = await this.findLayered(file, path, position)
      if (layered.length) return layered
      return super.findDefinition(file, position, signal)
    }
    const found = await super.findDefinition(file, position, signal)
    return signal?.aborted || found.length || !path ? found : this.findLayered(file, path, position)
  }

  private async findLayered(
    file: OpenDocument,
    path: string,
    offset: number
  ): Promise<readonly lsp.Location[]> {
    const { document } = file
    const { version, text } = document
    const line = text.lineAt(offset)
    const position = { line, character: offset - text.lineStart(line) }
    const found = await this.project.layeredDefinitions?.(path, position).catch(() => [])
    if (!found || document.version !== version) return []
    return found.map(({ path: target, range }) => ({ uri: this.project.toFileUri(target), range }))
  }

  openFile(uri: string, position?: lsp.Position): void {
    if (/^https?:/i.test(uri)) return void openExternalUri(uri)
    const path = this.project.toProjectPath(uri)
    if (path) void this.project.openLocation(path, position)
  }

  private notified(method: string, params: unknown): void {
    const { project } = this
    switch (method) {
      case '$/progress': {
        const { token, value } = params as { token: string | number; value: LspWorkDoneProgress }
        if (typeof value?.kind === 'string') project.onProgress?.(token, value)
        break
      }
      case 'salp/languages': {
        const { languages, errors = [] } = params as {
          languages?: ContributedLanguage[]
          errors?: string[]
        }
        if (Array.isArray(languages)) this.setContributedLanguages(languages)
        for (const error of errors) project.onServerLog?.('error', error)
        break
      }
      case 'salp/built':
        project.onBuilt?.()
        break
      case 'window/logMessage': {
        const { type, message } = params as lsp.LogMessageParams
        const level = LOG_LEVELS[type]
        if (level) project.onServerLog?.(level, message)
      }
    }
  }
}

/** The id a file is opened with in the server, or null if the server does not know its language. */
export function serverLanguageOf(
  client: IdeLanguageClient,
  path: string,
  language?: string
): string | null {
  const { contributedLanguages } = client
  if (!isSalpLspLanguage(client.languageIdForPath(path), contributedLanguages)) return null
  const id = lspLanguageIdFromPath(path, language, contributedLanguages)
  return isSalpLspLanguage(id, contributedLanguages) ? id : null
}
