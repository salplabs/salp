import { detectRuntimeKind } from './runtimeKind'
import type { LanguageServerConnection, OpenLanguageServerOptions } from './languageServer'

export type {
  Transport,
  WorkspaceFileChange,
  WorkspaceSnapshot,
  LanguageServerConnection,
  OpenLanguageServerOptions
} from './languageServer'

export {
  normalizeRootUri,
  joinWorkspaceUri,
  relativePathFromWorkspaceUri,
  createVirtualWorkspaceRootUri,
  createNativeWorkspaceRootUri
} from './lspUris'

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
    const { openTauriLanguageServer } = await import('./tauriLsp')
    return openTauriLanguageServer({
      ...options,
      projectPath: options.projectPath
    })
  }

  if (!options.directoryHandle) {
    throw new Error('Web LSP requires a directoryHandle')
  }
  const { openWebLanguageServer } = await import('./webLsp')
  return openWebLanguageServer({
    ...options,
    directoryHandle: options.directoryHandle
  })
}
