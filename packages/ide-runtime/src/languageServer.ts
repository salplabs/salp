export type { WorkspaceFileChange } from '@salplabs/protocol'
import type { LspRequestConnection } from './lspRequests'
import type {
  LspOutsideChanges,
  LspWorkspaceSnapshot,
  ScriptModule,
  WorkspaceFileChange
} from '@salplabs/protocol'
import type { JigsawPreviewInput, JigsawPreviewResult } from './jigsawPreview'
import type { LanguageQueryConnection } from './languageQueries'

/** Files other programs changed, as the index has them now. */
export type OutsideChanges = Omit<LspOutsideChanges, 'batch'>
export type WorkspaceSnapshot = LspWorkspaceSnapshot<string>

/** How the editors introduce themselves to the server, on every host. */
export const LANGUAGE_INITIALIZATION = { workspaceDiagnostics: true }

/**
 * Runtime-neutral language-server connection used by web workers and Tauri.
 * Carries the messages of the editors, and adds typed project queries, URI
 * helpers and disposal.
 */
export type LanguageServerConnection = LspRequestConnection &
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
    applyWorkspaceFileChanges: (changes: readonly WorkspaceFileChange[]) => Promise<void>
    setWorkspaceSnapshot?: (snapshot: WorkspaceSnapshot) => Promise<void>
    /** Assemble a jigsaw preview from the session's index, after sent edits. */
    assembleJigsaw?: (input: JigsawPreviewInput) => Promise<JigsawPreviewResult>
    /** The Minecraft modules of the project's scripts, after looking for newer types if `update`. */
    scriptModules: (update: boolean) => Promise<ScriptModules>
    dispose: () => Promise<void>
  }

export type ScriptModules = {
  modules: ScriptModule[]
  /** What an update could not download. */
  problems: string[]
}

/** Opening failed, and so did ending what it had started: a worker may still run. */
export class LanguageServerReleaseError extends AggregateError {
  override name = 'LanguageServerReleaseError'
}

export type OpenLanguageServerOptions = {
  /**
   * Nobody wants this server any more. The opening then ends what it started and settles without
   * waiting for the host. Once the connection is there, `dispose` ends it.
   */
  signal?: AbortSignal
  /** Stable workspace root URI. Generated when omitted. */
  rootUri?: string
  /** Native absolute path (Tauri) or directory handle (web). */
  projectPath?: string
  directoryHandle?: FileSystemDirectoryHandle
  /** Report a transport failure that requires opening a fresh connection. */
  onConnectionError?: (error: Error) => void
  /** Desktop only: other programs changed files, and the index has taken them in. */
  onOutsideChanges?: (changes: OutsideChanges) => void
  /** Web only: true once the server computes for too long to answer, false once it answers again. */
  onBusy?: (isBusy: boolean) => void
}
