import { untilAborted } from '@salplabs/task-queue'
import { detectRuntimeKind } from './runtimeKind'
import type { LanguageServerConnection, OpenLanguageServerOptions } from './languageServer'

export type {
  OutsideChanges,
  WorkspaceFileChange,
  WorkspaceSnapshot,
  LanguageServerConnection,
  OpenLanguageServerOptions
} from './languageServer'
export { LanguageServerReleaseError } from './languageServer'

export async function openLanguageServer(
  options: OpenLanguageServerOptions & {
    projectId: string
    projectPath?: string
    directoryHandle?: FileSystemDirectoryHandle
  }
): Promise<LanguageServerConnection> {
  const kind = detectRuntimeKind()
  if (kind === 'tauri') {
    if (!options.projectPath) {
      throw new Error('Tauri LSP requires an absolute projectPath')
    }
    const { openTauriLanguageServer } = await untilAborted(import('./tauriLsp'), options.signal)
    return openTauriLanguageServer({
      ...options,
      projectPath: options.projectPath
    })
  }

  if (!options.directoryHandle) {
    throw new Error('Web LSP requires a directoryHandle')
  }
  const { openWebLanguageServer } = await untilAborted(import('./webLsp'), options.signal)
  return openWebLanguageServer({
    ...options,
    directoryHandle: options.directoryHandle
  })
}
