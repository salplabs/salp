import type { BuildOptions, ProjectSession } from './contracts'
import type { SalpRuntimeKind } from './runtimeKind'
import { detectRuntimeKind, installRuntimeKind } from './runtimeKind'

export type RuntimeSessionLocation =
  | { kind: 'native'; path: string }
  | { kind: 'web'; root: FileSystemDirectoryHandle }

export type ProjectSessionPort = {
  open: (location: RuntimeSessionLocation, options?: BuildOptions) => Promise<ProjectSession>
}

/** Boot-time host ports: explicit runtime kind plus adapters keyed off it. */
export type HostRuntimePorts = {
  kind: SalpRuntimeKind
  projectSession: ProjectSessionPort
}

/**
 * Runtime-neutral session port. UI orchestration should choose a location;
 * only this adapter knows whether the session is native Rust/Tauri or WASM.
 */
export function createProjectSessionPort(runtime: SalpRuntimeKind): ProjectSessionPort {
  if (runtime === 'tauri') {
    return {
      async open(location, options) {
        if (location.kind !== 'native') {
          throw new Error('A native runtime requires a native project path.')
        }
        const { openNativeProjectSession } = await import('./tauriAdapter')
        return openNativeProjectSession(location.path, { ...options, savedOnly: true, lazy: true })
      }
    }
  }

  return {
    async open(location, options) {
      if (location.kind !== 'web') {
        throw new Error('A web runtime requires a File System Access directory.')
      }
      const { openWebProjectSession } = await import('./webAdapter')
      return openWebProjectSession(location.root, { ...options, savedOnly: true, lazy: true })
    }
  }
}

/**
 * Construct host ports from an explicit kind (or the current detected kind) and
 * install that kind so later `detectRuntimeKind()` call sites stop re-sniffing.
 */
export function createHostRuntimePorts(
  kind: SalpRuntimeKind = detectRuntimeKind()
): HostRuntimePorts {
  installRuntimeKind(kind)
  return {
    kind,
    projectSession: createProjectSessionPort(kind)
  }
}
