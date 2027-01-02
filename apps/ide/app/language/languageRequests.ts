import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import type { LanguageServerConnection, OpenedProject } from '@salplabs/ide-runtime/browser'
import { isProjectTypesPath } from '@salplabs/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { EditorDocument } from '@salplabs/pegea/document'
import type { PeekLease } from '@salplabs/pegea/extensions/peek'
import { releaseFor } from '~/workbench/preview/layeredFiles'
import { readVanillaFile } from '~/vanillaPacks/vanillaSource'
import type { AppLanguageClient } from './client/appLanguageClient'
import type { WorkspaceFiles, WorkspaceTextEdits } from './client/workspaceEdits'

export type LanguageOperationOwner = {
  project: OpenedProject
  isCurrent(): boolean
}

/** What the editor and the language server ask of the workbench while they are connected. */
export type LanguageRequests = {
  loadFile: (
    path: string,
    owner: LanguageOperationOwner
  ) => Promise<{ path: string; content: string } | null>
  /** The text of a file that is open in the IDE. */
  documentOf: WorkspaceFiles['documentOf']
  workspaceDocuments: WorkspaceFiles['workspaceDocuments']
  acquirePeek?(
    path: string,
    content: string | undefined,
    owner: LanguageOperationOwner
  ): PeekLease | null
  /** Opens a file for an edit, without showing it. `text` is what the edit was made for. */
  openDocument: (
    path: string,
    text: string,
    owner: LanguageOperationOwner
  ) => Promise<EditorDocument | null>
  applyTextEdits?(
    edits: WorkspaceTextEdits,
    owner: LanguageOperationOwner,
    rename?: WorkspaceMove
  ): Promise<boolean>
  /** Shows a file through the shell's file openers. */
  openLocation: (
    path: string,
    position: { line: number; character: number } | undefined,
    owner: LanguageOperationOwner,
    inTab?: boolean
  ) => Promise<unknown> | void
  renameFile?: (
    oldPath: string,
    newPath: string,
    content: string | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean> | boolean
  createFile?: (
    path: string,
    options: { overwrite?: boolean; ignoreIfExists?: boolean } | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean | 'ignored'> | boolean | 'ignored'
  deleteFile?: (
    path: string,
    options: { recursive?: boolean; ignoreIfNotExists?: boolean } | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean> | boolean
}

/**
 * What the client of one connection asks for. Once `owner` was replaced, nothing reaches the
 * workbench, and late answers are dropped.
 */
export function clientRequests(
  lsp: LanguageServerConnection,
  answers: LanguageRequests,
  owner: LanguageOperationOwner
) {
  return {
    rootUri: lsp.rootUri,
    layeredDefinitions: async (path, position) => {
      // A vanilla path's own release, else the selected one; without an
      // installed release the session's own answer stands.
      const vanilla = owner.isCurrent() ? await releaseFor(path) : null
      if (!vanilla || !owner.isCurrent()) return []
      const result = await lsp.query({ type: 'definitions', path, position, vanilla })
      return owner.isCurrent() && result.type === 'definitions' ? result.locations : []
    },
    toFileUri: path => lsp.toFileUri(path),
    toProjectPath: uri => lsp.toProjectPath(uri),
    loadFile: async path => {
      if (!owner.isCurrent()) return null
      const vanilla = parseVanillaResourcePath(path)
      if (vanilla) {
        const bytes = await readVanillaFile(vanilla.version, vanilla.path)
        return owner.isCurrent() ? { path, content: new TextDecoder().decode(bytes) } : null
      }
      if (isProjectTypesPath(path)) {
        const result = await lsp.query({ type: 'typeScriptSource', path })
        return owner.isCurrent() && result.type === 'typeScriptSource' && result.source !== null
          ? { path, content: result.source }
          : null
      }
      const result = await answers.loadFile(path, owner)
      return owner.isCurrent() ? result : null
    },
    documentOf: path => (owner.isCurrent() ? answers.documentOf(path) : undefined),
    workspaceDocuments: () => (owner.isCurrent() ? answers.workspaceDocuments() : []),
    acquirePeek: (path, content) =>
      owner.isCurrent() ? (answers.acquirePeek?.(path, content, owner) ?? null) : null,
    openDocument: async (path, text) => {
      const document = owner.isCurrent() ? await answers.openDocument(path, text, owner) : null
      return owner.isCurrent() ? document : null
    },
    applyTextEdits:
      answers.applyTextEdits && ((edits, rename) => answers.applyTextEdits!(edits, owner, rename)),
    openLocation: (path, position, inTab) => {
      if (owner.isCurrent()) return answers.openLocation(path, position, owner, inTab)
    },
    storeText: (path, source) => {
      if (owner.isCurrent())
        void lsp.applyWorkspaceFileChange({ path, source }).catch(() => undefined)
    },
    renameFile:
      answers.renameFile &&
      (async (oldPath, newPath, content) => {
        if (!owner.isCurrent()) return false
        const applied = await answers.renameFile!(oldPath, newPath, content, owner)
        return owner.isCurrent() && applied
      }),
    createFile:
      answers.createFile &&
      (async (path, input) => {
        if (!owner.isCurrent()) return false
        const applied = await answers.createFile!(path, input, owner)
        return owner.isCurrent() && applied
      }),
    deleteFile:
      answers.deleteFile &&
      (async (path, input) => {
        if (!owner.isCurrent()) return false
        const applied = await answers.deleteFile!(path, input, owner)
        return owner.isCurrent() && applied
      })
  } satisfies Partial<ConstructorParameters<typeof AppLanguageClient>[0]>
}
