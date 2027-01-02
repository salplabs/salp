import { mapConcurrent } from '@salplabs/task-queue'
import { Text, type Changes, type EditorDocument } from '@salplabs/pegea/document'
import {
  changesFrom,
  offsetOf,
  type OpenDocument,
  type Requests,
  type Snapshot
} from '@salplabs/pegea-lsp'
import type * as lsp from 'vscode-languageserver-protocol'
import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import type { AppLanguageClient } from './appLanguageClient'

/** What the IDE does with the files of the project. Paths are relative to the project. */
export interface WorkspaceFiles {
  toProjectPath(uri: string): string | null
  toFileUri(path: string): string
  /** The text of a file that is open in the IDE. */
  documentOf(path: string): EditorDocument | undefined
  /** Includes documents held only by shared history. */
  workspaceDocuments(): Iterable<readonly [string, EditorDocument]>
  loadFile(path: string): Promise<{ path: string; content: string } | null>
  /**
   * Opens a file without showing it, so that an edit is a change to save. `text` is what the edit
   * was made for. Returns null if that is not possible.
   */
  openDocument(path: string, text: string): Promise<EditorDocument | null>
  applyTextEdits?(edits: WorkspaceTextEdits, rename?: WorkspaceMove): Promise<boolean>
  renameFile?(from: string, to: string, content?: string): Promise<boolean>
  /** An existing file that the edit wants to keep is `ignored`. */
  createFile?(path: string, options?: lsp.CreateFileOptions): Promise<boolean | 'ignored'>
  deleteFile?(path: string, options?: lsp.DeleteFileOptions): Promise<boolean>
}

type FileStep = lsp.CreateFile | lsp.RenameFile | lsp.DeleteFile
type Step = lsp.TextDocumentEdit | FileStep
type EditRequest = 'textDocument/rename' | 'workspace/willRenameFiles' | 'codeAction/resolve'

/** The texts that the server knew when it was asked for an edit. */
export type Texts = ReadonlyMap<string, RequestedText | undefined>
type OpenText =
  | { document: EditorDocument; file: OpenDocument; snapshot: Snapshot }
  /** Only shared history holds it. The server doesn't know it, and may have read the file. */
  | { document: EditorDocument; version: number; hash?: number }
type RequestedText = OpenText | { hash: number }
/** Salp's server adds the {@link textHash} of each closed file that an edit is about. */
type SourcedEdit = lsp.WorkspaceEdit & { sources?: Record<string, number> }

/** The changes of one file, once they are known to fit. */
interface Prepared {
  readonly document: EditorDocument
  readonly version: number
  readonly changes: Changes
}

export type WorkspaceTextEdits = ReadonlyMap<string, Prepared>

/** A file that has to be opened to change it. */
interface Closed {
  readonly step: lsp.TextDocumentEdit
  readonly path: string
  readonly source: string
}

const MOST_LOADS = 8

/** Applies edits of the server that may concern any file of the project. */
export class WorkspaceEdits {
  constructor(
    private readonly client: AppLanguageClient,
    private readonly files: WorkspaceFiles
  ) {}

  /** Take these at the same time as the request for an edit is made. */
  texts() {
    const texts = new Map<string, RequestedText>()
    for (const file of this.client.documents.values())
      texts.set(file.uri, { document: file.document, file, snapshot: file.snapshot() })
    for (const [path, document] of this.files.workspaceDocuments()) {
      const uri = this.files.toFileUri(path)
      if (!texts.has(uri)) texts.set(uri, { document, version: document.version })
    }
    return texts
  }

  /** Asks for an edit, and remembers which texts the answer is about. */
  async request<M extends EditRequest>(
    method: M,
    params: Requests[M][0]
  ): Promise<{ result: Requests[M][1]; texts: Texts }> {
    const call = this.client.connection.request(method, params)
    const texts = this.texts()
    const result = await call.answer
    const { sources = {} } = (result ?? {}) as SourcedEdit
    for (const [uri, hash] of Object.entries(sources)) {
      const known = texts.get(uri)
      if (!known || !('file' in known)) texts.set(uri, { ...known, hash })
    }
    return { result, texts }
  }

  /**
   * Finds what names a file by its path, which the server only knows before the file moves. What it
   * returns makes all of that use the new path once it has moved, and is false if some of it could
   * not.
   */
  async updateFileReferences(oldUri: string, newUri: string): Promise<() => Promise<boolean>> {
    const { result, texts } = await this.request('workspace/willRenameFiles', {
      files: [{ oldUri, newUri }]
    })
    if (!result || isEmpty(result)) return async () => true
    const from = this.files.toProjectPath(oldUri)
    const to = this.files.toProjectPath(newUri)
    const apply = from && to && (await this.prepareAll(result, texts, new WorkspaceMove(from, to)))
    if (!apply) throw new Error('A file that names it could not be edited.')
    return apply
  }

  /**
   * Applies all of an edit, or nothing of it if some text does not fit any more. Files that only
   * exist once the edit has created or moved them are read when it is their turn. So is a file that
   * the user changes while others move: if the edit no longer fits then, what came before stays.
   */
  async apply(edit: lsp.WorkspaceEdit, texts: Texts): Promise<boolean> {
    return (await (await this.prepareAll(edit, texts))?.()) ?? false
  }

  /** Returns what applies the edit, or null if it does not fit. */
  private async prepareAll(
    edit: lsp.WorkspaceEdit,
    texts: Texts,
    move?: WorkspaceMove
  ): Promise<(() => Promise<boolean>) | null> {
    const steps = stepsOf(edit)
    const { known, later } = splitSteps(steps, texts)
    const prepared = await this.prepare(known, texts)
    if (!prepared) return null
    if (this.files.applyTextEdits && known.length) {
      const fileSteps = steps.filter(step => 'kind' in step)
      if (!fileSteps.length && known.length > 1) return () => this.applyTextPlan(prepared, move)
      const [rename] = fileSteps
      // Edits that depend on newly created names still have to run in server order.
      if (
        !move &&
        fileSteps.length === 1 &&
        rename?.kind === 'rename' &&
        steps.every(step => 'kind' in step || !step.edits.length || prepared.has(step))
      ) {
        const from = this.files.toProjectPath(rename.oldUri)
        const to = this.files.toProjectPath(rename.newUri)
        if (!from || !to) return null
        return () => this.applyTextPlan(prepared, undefined, new WorkspaceMove(from, to))
      }
    }

    return async () => {
      let isApplied = false
      for (const step of steps) {
        if ('kind' in step) {
          if (!(await this.applyFileStep(step))) return false
        } else if (step.edits.length) {
          let ready = prepared.get(step)
          if (!ready) ready = (await this.prepare([step], later))?.get(step)
          else if (ready.document.version !== ready.version && texts.has(step.textDocument.uri))
            ready = (await this.prepare([step], texts))?.get(step)
          if (!ready || !this.currentPath(step, ready, move)) return false
          if (!ready.document.edit({ changes: ready.changes })) return false
        }
        isApplied = true
      }
      return isApplied
    }
  }

  /** Finds out what every step changes, before the first one does. */
  private async prepare(
    steps: readonly lsp.TextDocumentEdit[],
    texts: Texts
  ): Promise<Map<lsp.TextDocumentEdit, Prepared> | null> {
    const prepared = new Map<lsp.TextDocumentEdit, Prepared>()
    const closed: Closed[] = []
    let fits = true
    await mapConcurrent(steps, MOST_LOADS, async step => {
      if (!fits) return
      const about = texts.get(step.textDocument.uri)
      const found =
        about && 'document' in about
          ? this.prepareOpen(step, about)
          : await this.load(step, about?.hash)
      if (!found) fits = false
      else if ('source' in found) closed.push(found)
      else prepared.set(step, found)
    })
    if (!fits) return null
    // Files open only once everything else fits.
    for (const { step, path, source } of closed) {
      const document = await this.files.openDocument(path, source)
      if (!document || document.text.toString() !== source) return null
      const ready = prepareIn(document, changesIn(document.text, step.edits))
      if (!ready) return null
      prepared.set(step, ready)
    }
    for (const [step, ready] of prepared) if (!this.currentPath(step, ready)) return null
    return prepared
  }

  private currentPath(
    step: lsp.TextDocumentEdit,
    { document, version }: Prepared,
    move?: WorkspaceMove
  ) {
    let path = this.files.toProjectPath(step.textDocument.uri)
    if (!path || document.version !== version || !document.canEdit()) return null
    path = move?.destination(path) ?? path
    return this.files.documentOf(path) === document ? path : null
  }

  private prepareOpen(
    { textDocument: { uri, version }, edits }: lsp.TextDocumentEdit,
    about: OpenText
  ): Prepared | null {
    const { document } = about
    const file = this.client.documents.get(uri)
    if (file && file.document !== document) return null
    if (version != null && document.version !== version) return null
    if ('file' in about)
      return prepareIn(document, changesFrom(about.file, about.snapshot, edits as lsp.TextEdit[]))
    if (document.version !== about.version) return null
    if (about.hash !== undefined && textHash(document.text.toString()) !== about.hash) return null
    return prepareIn(document, changesIn(document.text, edits))
  }

  private async load(step: lsp.TextDocumentEdit, hash?: number): Promise<Closed | null> {
    const { uri, version } = step.textDocument
    const path = this.files.toProjectPath(uri)
    if (
      path === null ||
      version != null ||
      this.client.documents.get(uri) ||
      this.files.documentOf(path)
    )
      return null
    const loaded = await this.files.loadFile(path)
    if (!loaded || this.files.documentOf(path)) return null
    if (hash !== undefined && textHash(loaded.content) !== hash) return null
    const source = loaded.content.replace(/\r\n?/g, '\n')
    return changesIn(Text.of(source), step.edits) && { step, path, source }
  }

  /** A symbol rename has one undo step even when it touches several files. */
  private async applyTextPlan(
    prepared: Map<lsp.TextDocumentEdit, Prepared>,
    move?: WorkspaceMove,
    rename?: WorkspaceMove
  ) {
    const byPath = new Map<string, Prepared>()
    for (const [step, ready] of prepared) {
      const path = this.currentPath(step, ready, move)
      if (!path || byPath.has(path)) return false
      byPath.set(path, ready)
    }
    return this.files.applyTextEdits!(byPath, rename)
  }

  private async applyFileStep(step: FileStep): Promise<boolean> {
    const { files, client } = this
    if (step.kind === 'rename') {
      const from = files.toProjectPath(step.oldUri)
      const to = files.toProjectPath(step.newUri)
      if (!from || !to || !files.renameFile) return false
      if (!(await files.renameFile(from, to, files.documentOf(from)?.text.toString()))) return false
      client.dropFile(step.oldUri)
      return true
    }
    const path = files.toProjectPath(step.uri)
    if (!path) return false
    if (step.kind === 'create') return !!(await files.createFile?.(path, step.options))
    if (!(await files.deleteFile?.(path, step.options))) return false
    client.dropFile(step.uri)
    return true
  }
}

function splitSteps(steps: Step[], texts: Texts) {
  // A rename step carries the captured text to the new URI.
  const later = new Map<string, RequestedText | undefined>()
  const known: lsp.TextDocumentEdit[] = []
  for (const step of steps) {
    if (!('kind' in step)) {
      if (step.edits.length && !later.has(step.textDocument.uri)) known.push(step)
    } else if (step.kind === 'create') later.set(step.uri, undefined)
    else if (step.kind === 'rename')
      later.set(step.newUri, later.get(step.oldUri) ?? texts.get(step.oldUri))
  }
  return { known, later }
}

/**
 * FNV-1a over UTF-16, as `text_hash` of the server computes it. Every line end counts as the `\n` that
 * an editor makes of it. The server knows no single `\r` as one, so it gets another number for those.
 */
export function textHash(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit !== 13) hash = Math.imul(hash ^ unit, 0x01000193)
    else if (text.charCodeAt(index + 1) !== 10) hash = Math.imul(hash ^ 10, 0x01000193)
  }
  return hash >>> 0
}

/** How much an edit does, to tell the user. */
export function summaryOf(edit: lsp.WorkspaceEdit): { files: number; operations: number } {
  const files = new Set<string>()
  let operations = 0
  for (const step of stepsOf(edit))
    if ('kind' in step) operations++
    else files.add(step.textDocument.uri)
  return { files: files.size, operations }
}

const isEmpty = (edit: lsp.WorkspaceEdit) => stepsOf(edit).length === 0

/** The steps of an edit, with everything for one file that the server put into parts in one. */
function stepsOf({ changes, documentChanges }: lsp.WorkspaceEdit): Step[] {
  if (documentChanges) {
    const steps: Step[] = []
    const byUri = new Map<string, lsp.TextDocumentEdit>()
    for (const change of documentChanges) {
      if ('kind' in change) {
        // What comes before a file moves or goes away must not end up behind it.
        for (const uri of change.kind === 'rename' ? [change.oldUri, change.newUri] : [change.uri])
          byUri.delete(uri)
        steps.push(change)
        continue
      }
      const { uri } = change.textDocument
      const known = byUri.get(uri)
      if (known) known.edits.push(...change.edits)
      else {
        const step = { textDocument: change.textDocument, edits: [...change.edits] }
        byUri.set(uri, step)
        steps.push(step)
      }
    }
    return steps
  }
  return Object.entries(changes ?? {}).map(([uri, edits]) => ({
    textDocument: { uri, version: null },
    edits
  }))
}

function prepareIn(document: EditorDocument, changes: Changes | null): Prepared | null {
  const fitting = changes && withoutOverlap(changes)
  return fitting && { document, version: document.version, changes: fitting }
}

function changesIn(text: Text, edits: lsp.TextDocumentEdit['edits']): Changes | null {
  const changes = (edits as lsp.TextEdit[]).map(({ range, newText }) => ({
    from: offsetOf(text, range.start),
    to: offsetOf(text, range.end),
    insert: text.create(newText)
  }))
  return withoutOverlap(changes.toSorted((a, b) => a.from - b.from || a.to - b.to))
}

/** Null if the changes contradict each other. */
function withoutOverlap(changes: Changes): Changes | null {
  let end = 0
  for (const { from, to } of changes) {
    if (from < end || to < from) return null
    end = to
  }
  return changes
}
