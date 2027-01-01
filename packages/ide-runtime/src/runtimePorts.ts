import type { BuildOptions, ProjectSession } from './contracts'
import { detectRuntimeKind, installRuntimeKind, type SalpRuntimeKind } from './runtimeKind'

type SessionLocation =
  | { kind: 'native'; path: string }
  | { kind: 'web'; root: FileSystemDirectoryHandle }

/** The IDE opens saved files lazily. Each runtime accepts only its own kind of root. */
export function createHostRuntimePorts(kind: SalpRuntimeKind = detectRuntimeKind()) {
  installRuntimeKind(kind)
  async function open(location: SessionLocation, options?: BuildOptions): Promise<ProjectSession> {
    if (kind === 'tauri') {
      if (location.kind !== 'native')
        throw new Error('A native runtime requires a native project path.')
      const { openNativeProjectSession } = await import('./tauriAdapter')
      return openNativeProjectSession(location.path, { ...options, savedOnly: true, lazy: true })
    }
    if (location.kind !== 'web')
      throw new Error('A web runtime requires a File System Access directory.')
    const { openWebProjectSession } = await import('./webAdapter')
    return openWebProjectSession(location.root, { ...options, savedOnly: true, lazy: true })
  }
  return { kind, projectSession: { open } }
}
