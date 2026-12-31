import { createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'
import { vanillaPacks, type VanillaPacks } from '~/shared/vanillaPacks'
import {
  removeStorage,
  requestStorage,
  requestVanillaReleases
} from '@salplabs/ide-runtime/browser'
import type { StorageArea, StorageEntry, VanillaRelease } from '@salplabs/ide-runtime/protocol'
import { forgetVanillaCatalogs } from '~/shared/vanillaSource'

export type VanillaSettings = ReturnType<typeof createVanillaSettings>

export type VanillaSettingsSource = {
  /** Device storage and, given a native project root, the project's `salp/.local/`;
   * only `areas` when given. */
  storage(rootPath?: string, areas?: StorageArea[]): Promise<StorageEntry[]>
  remove(id: string, rootPath?: string): Promise<void>
  releases(): Promise<VanillaRelease[]>
}

const defaultSource: VanillaSettingsSource = {
  releases: requestVanillaReleases,
  storage: requestStorage,
  remove: removeStorage
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Vanilla Packs and Storage settings. Install state is the shared packs
 * state; this owns only the release list for the version field and the
 * storage listing (installed vanilla releases are storage entries too).
 */
export function createVanillaSettings(
  source: VanillaSettingsSource = defaultSource,
  packs: Pick<
    VanillaPacks,
    'state' | 'canDownload' | 'ensure' | 'refresh' | 'request'
  > = vanillaPacks,
  /** The open project's native root, whose `salp/.local/` entries are listed too. */
  rootPath: () => string | undefined = () => undefined
) {
  const [releases, setReleases] = createSignal({
    loading: false,
    error: null as string | null,
    entries: [] as VanillaRelease[]
  })
  const [storage, setStorage] = createSignal({
    loaded: false,
    loading: false,
    entries: [] as StorageEntry[],
    error: null as string | null,
    removing: [] as string[],
    /** The open project's `salp/.local/` was listed (native projects only). */
    projectListed: false
  })
  type Storage = ReturnType<typeof storage>
  const updateStorage = (patch: Partial<Storage>) =>
    void setStorage(storage => ({ ...storage, ...patch }))
  let loadingReleases = false
  const removing = new Set<string>()
  let active = true
  let storageRequest = 0
  /** The project root the listed project entries belong to. */
  let listedRoot: string | undefined
  /** The areas the last listing asked for; reloads keep asking for them. */
  let listedAreas: StorageArea[] | undefined
  onCleanup(() => {
    active = false
  })

  async function loadReleases() {
    if (!active || loadingReleases) return
    loadingReleases = true
    setReleases(({ entries }) => ({ loading: true, error: null, entries }))
    try {
      const entries = await source.releases()
      if (active) setReleases({ loading: false, error: null, entries })
    } catch (cause) {
      if (active) setReleases(({ entries }) => ({ loading: false, error: message(cause), entries }))
    } finally {
      loadingReleases = false
    }
  }

  async function loadStorage(areas: StorageArea[] | undefined) {
    if (!active) return
    const request = ++storageRequest
    listedAreas = areas
    updateStorage({ loading: true, error: null })
    try {
      const root = rootPath()
      const entries = await source.storage(root, areas)
      if (!active || request !== storageRequest) return
      listedRoot = root
      updateStorage({
        loaded: true,
        loading: false,
        entries,
        projectListed: root !== undefined && areas === undefined
      })
    } catch (cause) {
      if (active && request === storageRequest)
        updateStorage({ loaded: true, loading: false, error: message(cause) })
    }
  }

  async function removeStorageEntry(id: string) {
    const entry = untrack(storage).entries.find(entry => entry.id === id && !entry.inUse)
    if (!active || removing.has(id) || !entry) return
    removing.add(id)
    updateStorage({ removing: [...removing], error: null })
    try {
      // The root the entry was listed for, not a project opened since.
      await source.remove(id, entry.scope === 'project' ? listedRoot : undefined)
      removing.delete(id)
      if (!active) return
      setStorage(storage => ({
        ...storage,
        removing: [...removing],
        entries: storage.entries.filter(entry => entry.id !== id)
      }))
      if (entry.area === 'vanilla') {
        forgetVanillaCatalogs()
        // The removed download may have been the settings' release.
        void packs.refresh()
      }
      void loadStorage(listedAreas)
    } catch (cause) {
      removing.delete(id)
      if (active) updateStorage({ removing: [...removing], error: message(cause) })
    }
  }

  // An install finishing anywhere lists the new download here.
  createEffect(
    () => packs.state().status,
    status => {
      if (status.kind === 'installed' && untrack(storage).loaded) void loadStorage(listedAreas)
    },
    { defer: true }
  )

  return {
    packs,
    releases,
    storage,
    loadReleases,
    /** Every area, or only `areas` (the Vanilla Packs page sizes only its own). */
    loadStorage(areas?: StorageArea[]) {
      void packs.ensure()
      return loadStorage(areas)
    },
    removeStorage: removeStorageEntry
  }
}
