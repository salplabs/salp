export type { Transport } from '@salpland/codemirror-lsp'

export type { WorkspaceFileChange } from '@salpland/protocol'
import type { Transport } from '@salpland/codemirror-lsp'
import type { WorkspaceFileChange, LspWorkspaceSnapshot } from '@salpland/protocol'
import type { JigsawPreviewInput, JigsawPreviewResult } from './jigsawPreview'
import type { LanguageQueryConnection } from './languageQueries'
export type WorkspaceSnapshot = LspWorkspaceSnapshot<string>

/**
 * Runtime-neutral language-server connection used by web workers and Tauri.
 * Implements the CodeMirror `Transport` shape plus typed project queries,
 * URI helpers and disposal.
 */
export type LanguageServerConnection = Transport &
  LanguageQueryConnection & {
    rootUri: string
    sessionId: string
    /** Wait until the host has finished opening/seeding the workspace. */
    ready: Promise<void>
    toFileUri: (projectPath: string) => string
    toProjectPath: (fileUri: string) => string | null
    /** Drain queued edits, background analysis, and published diagnostic delivery. */
    waitForDiagnostics: () => Promise<void>
    applyWorkspaceFileChange: (change: WorkspaceFileChange) => Promise<void>
    applyWorkspaceFileChanges?: (changes: readonly WorkspaceFileChange[]) => Promise<void>
    setWorkspaceSnapshot?: (snapshot: WorkspaceSnapshot) => Promise<void>
    /** Assemble a jigsaw preview from the session's index, after sent edits. */
    assembleJigsaw?: (input: JigsawPreviewInput) => Promise<JigsawPreviewResult>
    dispose: () => Promise<void>
  }

export type OpenLanguageServerOptions = {
  /** Stable workspace root URI. Generated when omitted. */
  rootUri?: string
  /** Native absolute path (Tauri) or directory handle (web). */
  projectPath?: string
  directoryHandle?: FileSystemDirectoryHandle
  /** Report a transport failure that requires opening a fresh connection. */
  onConnectionError?: (error: Error) => void
}
