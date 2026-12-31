import { invoke } from '@tauri-apps/api/core'
import { decodeFrame, type NativeProjectLibrary, type RecentProject } from '@salplabs/protocol'

type StartupSnapshot = {
  catalog: {
    recent: RecentProject[]
    libraries: NativeProjectLibrary[]
    favorites: string[]
  }
  selected: { id: string; path: string; recovery: Uint8Array | null } | null
}

type Catalog = StartupSnapshot['catalog'] & {
  selected: { id: string; path: string } | null
}

let catalog: Promise<Catalog | null> | undefined
let journal: Promise<StartupSnapshot['selected']> | undefined

/** Start IPC at entry. Catalog and recovery have independent one-shot owners.
 * Never keep the binary frame alive through the catalog after consumption.
 * Reports whether a snapshot arrived and decoded. */
export function prebootNativeWorkspace(savedId: string | null): Promise<boolean> {
  const snapshot = invoke<ArrayBuffer>('take_startup_snapshot', { savedId })
    .then(bytes => decodeFrame<StartupSnapshot | null>(new Uint8Array(bytes)))
    .catch(() => null)
  catalog = snapshot.then(value => {
    if (!value) return null
    const selected = value.selected
    return {
      ...value.catalog,
      selected: selected ? { id: selected.id, path: selected.path } : null
    }
  })
  journal = snapshot.then(value => value?.selected ?? null)
  return snapshot.then(Boolean)
}

export function takeStartupCatalog() {
  const pending = catalog
  catalog = undefined
  return pending
}

export function invalidateStartupRecovery() {
  journal = undefined
}

export async function takeStartupRecovery(key: string) {
  const pending = journal
  journal = undefined
  const selected = await pending
  return selected && key === `native:${selected.path}` ? selected.recovery : null
}
