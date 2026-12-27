export type SalpRuntimeKind = 'web' | 'tauri'

let installedKind: SalpRuntimeKind | undefined

/**
 * Boot installs the host runtime kind once. Later installs with the same kind
 * are no-ops; a conflicting kind is a programming error.
 */
export function installRuntimeKind(kind: SalpRuntimeKind): void {
  if (installedKind !== undefined && installedKind !== kind) {
    throw new Error(`runtime kind already installed as '${installedKind}'`)
  }
  installedKind = kind
}

/** Sniff `__TAURI_INTERNALS__` — fallback when boot has not installed a kind. */
export function sniffRuntimeKind(): SalpRuntimeKind {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    return 'tauri'
  }
  return 'web'
}

/**
 * Prefer the boot-installed kind; sniff only when nothing was installed.
 * Call sites should treat this as the single runtime-kind source of truth.
 */
export function detectRuntimeKind(): SalpRuntimeKind {
  return installedKind ?? sniffRuntimeKind()
}

/** Test helper — clear the installed kind so sniffing is exercised again. */
export function resetRuntimeKindForTests(): void {
  installedKind = undefined
}

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window
}
