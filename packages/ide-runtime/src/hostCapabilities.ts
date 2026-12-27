import type { ProjectHubCapabilities, SalpCapabilities } from './contracts'
import { detectRuntimeKind } from './runtimeKind'
import { webHubCapabilities } from './webProjectHub'

/** Runtime-agnostic hub affordances (safe for the browser entry). */
export function hubCapabilities(): ProjectHubCapabilities {
  if (detectRuntimeKind() === 'tauri') {
    return {
      canOpenFolder: true,
      canCreateOpfs: false,
      canLinkLibrary: true,
      canUseNative: true,
      fileSystemAccess: false,
      runtime: 'tauri'
    }
  }
  return webHubCapabilities()
}

/** Load host build/search capabilities; Tauri is a dynamic import only. */
export async function loadCapabilities(): Promise<SalpCapabilities> {
  if (detectRuntimeKind() === 'tauri') {
    const { loadTauriCapabilities } = await import('./tauriAdapter')
    return loadTauriCapabilities()
  }
  const { loadWebCapabilities } = await import('./webAdapter')
  return loadWebCapabilities()
}
