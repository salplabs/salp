import { createEffect, createSignal, onCleanup } from '@solidjs/signals'
import { vanillaPacks, type VanillaPacks } from '~/shared/vanillaPacks'
import {
  removeStorage,
  requestStorage,
  requestVanillaReleases
} from '@salpland/ide-runtime/browser'
import type { StorageArea, StorageEntry, VanillaRelease } from '@salpland/ide-runtime/protocol'
import { forgetVanillaCatalogs } from '~/shared/vanillaSource'
import type { SettingsCommands, VanillaSettingsSnapshot } from '../../windows/contracts'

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
export function useVanillaSettings(
  source: VanillaSettingsSource = defaultSource,
  packs: Pick<
    VanillaPacks,
    'state' | 'canDownload' | 'ensure' | 'refresh' | 'request'
  > = vanillaPacks,
  /** The open project's native root, whose `salp/.local/` entries are listed too. */
  rootPath: () => string | undefined = () => undefined
) {
  let accepted: Omit<VanillaSettingsSnapshot, 'packs'> = {
    releases: { loading: false, error: null, entries: [] },
    storage: { loaded: false, loading: false, entries: [], error: null, removing: [] }
  }
  const [state, publish] = createSignal(accepted)
  const update = (patch: Partial<typeof accepted>) => {
    accepted = { ...accepted, ...patch }
    publish(accepted)
  }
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
    if (!active || accepted.releases.loading) return
    update({ releases: { loading: true, error: null, entries: accepted.releases.entries } })
    try {
      const entries = await source.releases()
      if (active) update({ releases: { loading: false, error: null, entries } })
    } catch (cause) {
      if (active)
        update({
          releases: { loading: false, error: message(cause), entries: accepted.releases.entries }
        })
    }
  }

  async function loadStorage(areas: StorageArea[] | undefined) {
    if (!active) return
    const request = ++storageRequest
    listedAreas = areas
    update({ storage: { ...accepted.storage, loading: true, error: null } })
    try {
      const root = rootPath()
      const entries = await source.storage(root, areas)
      if (active && request === storageRequest) {
        listedRoot = root
        update({
          storage: {
            ...accepted.storage,
            loaded: true,
            loading: false,
            entries: entries.map(entry => ({ ...entry })),
            projectListed: root !== undefined && areas === undefined,
            error: null
          }
        })
      }
    } catch (cause) {
      if (active && request === storageRequest)
        update({
          storage: { ...accepted.storage, loaded: true, loading: false, error: message(cause) }
        })
    }
  }

  async function removeStorageEntry(id: string) {
    const entry = accepted.storage.entries.find(entry => entry.id === id && !entry.inUse)
    if (!active || accepted.storage.removing.includes(id) || !entry) return
    update({
      storage: { ...accepted.storage, removing: [...accepted.storage.removing, id], error: null }
    })
    const finish = (patch: Partial<VanillaSettingsSnapshot['storage']>) => {
      if (active)
        update({
          storage: {
            ...accepted.storage,
            ...patch,
            removing: accepted.storage.removing.filter(entry => entry !== id)
          }
        })
    }
    try {
      // The root the entry was listed for, not a project opened since.
      await source.remove(id, entry.scope === 'project' ? listedRoot : undefined)
      finish({ entries: accepted.storage.entries.filter(entry => entry.id !== id) })
      if (entry.area === 'vanilla') {
        forgetVanillaCatalogs()
        // The removed download may have been the settings' release.
        void packs.refresh()
      }
      void loadStorage(listedAreas)
    } catch (cause) {
      finish({ error: message(cause) })
    }
  }

  // An install finishing anywhere lists the new download here.
  createEffect(
    () => packs.state().status,
    status => {
      if (status.kind === 'installed' && accepted.storage.loaded) void loadStorage(listedAreas)
    },
    { defer: true }
  )

  const commands: SettingsCommands['vanilla'] = {
    loadReleases: () => {
      void loadReleases()
    },
    loadStorage: areas => {
      void packs.ensure()
      void loadStorage(areas)
    },
    removeStorage: id => {
      void removeStorageEntry(id)
    },
    request: () => {
      void packs.request()
    },
    refresh: () => {
      void packs.refresh()
    }
  }
  const snapshot = (): VanillaSettingsSnapshot => ({
    ...state(),
    packs: { state: packs.state(), canDownload: packs.canDownload() }
  })
  return { snapshot, commands }
}
