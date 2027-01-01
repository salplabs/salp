import { browserDatabaseOf, clearBrowserDatabase, measureBrowserEntries } from './browserStorage'
import { detectRuntimeKind } from './runtimeKind'
import { servicePayload, type ResponseFor } from './serviceClient'
import type { LanguageQueryConnection } from './languageQueries'
import type {
  FeatureCatalogEntry,
  Request,
  MinecraftEdition,
  StorageArea,
  StorageEntry,
  VanillaCatalog,
  VanillaStatus,
  VanillaVersion,
  VanillaDownloadProgress
} from '@salplabs/protocol'
export type {
  MinecraftEdition,
  StorageArea,
  StorageBackend,
  StorageEntry,
  StorageScope,
  VanillaCatalog,
  VanillaCatalogFile,
  VanillaStatus,
  VanillaVersion,
  VanillaDownloadProgress
} from '@salplabs/protocol'

type VanillaServiceRequest = Extract<Request, { domain: 'vanilla' | 'language' | 'storage' }>

export interface VanillaCatalogOptions {
  edition?: MinecraftEdition
  /** A game version such as `1.21.120.4`; `null` selects the newest installed release. */
  version?: string | null
}

async function vanillaService<K extends VanillaServiceRequest>(
  request: K,
  signal?: AbortSignal
): Promise<ResponseFor<K>> {
  if (detectRuntimeKind() === 'tauri') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return tauriServiceRequest(request)
  }
  const { languageVanilla } = await import('./languageOps')
  return languageVanilla(request, signal)
}

/**
 * Layered queries before a project session exists: the release a query
 * carries answers alone, by the same resolver and with the same
 * `__vanilla__/` paths a project session gives once it is indexed. Other
 * queries need a session and reject.
 */
export const vanillaQueries: LanguageQueryConnection = {
  ready: Promise.resolve(),
  query: async (query, signal) =>
    (
      await vanillaService(
        {
          domain: 'language',
          request: { type: 'query', sessionId: null, query }
        },
        signal
      )
    ).result
}

/**
 * Every pack file of one immutable `Mojang/bedrock-samples` revision. Paths are
 * canonical `behavior_pack/…` or `resource_pack/…`; one full release ZIP is
 * installed explicitly before content is read locally. This request never downloads.
 */
export async function requestVanillaCatalog({
  edition = 'stable',
  version
}: VanillaCatalogOptions = {}): Promise<VanillaCatalog> {
  return servicePayload(
    await vanillaService({
      domain: 'vanilla',
      request: { type: 'catalog', edition, version: version?.trim() || null }
    })
  )
}

/** The bases of a duplicable file type in a release, named from its language file. */
export async function requestVanillaFeatureCatalog(
  version: VanillaVersion,
  kind: string
): Promise<FeatureCatalogEntry[]> {
  return servicePayload(
    await vanillaService({ domain: 'vanilla', request: { type: 'featureCatalog', version, kind } })
  ).entries
}

/** One vanilla file's bytes at the catalog's revision. */
export async function requestVanillaFile(
  version: VanillaVersion,
  path: string
): Promise<Uint8Array> {
  return (await vanillaService({ domain: 'vanilla', request: { type: 'file', version, path } }))
    .bytes
}

/** The files of one release, while it is installed. */
export async function requestInstalledVanillaCatalog(
  version: VanillaVersion
): Promise<VanillaCatalog> {
  return servicePayload(
    await vanillaService({ domain: 'vanilla', request: { type: 'installedCatalog', ...version } })
  )
}

/**
 * Install an official full release ZIP after host-side verification. The
 * service reads the release from `fileName` and checks the bytes against its
 * published digest.
 */
export async function requestVanillaInstallArchive(
  fileName: string,
  contents: Uint8Array,
  onProgress?: (progress: VanillaDownloadProgress) => void
): Promise<VanillaCatalog> {
  return servicePayload(
    await installing(
      null,
      () =>
        vanillaService({
          domain: 'vanilla',
          request: { type: 'installArchive', fileName, contents }
        }),
      onProgress
    )
  )
}

/**
 * Every storage area Salp keeps for itself (`STORAGE_AREAS`): device files,
 * this browser's databases and, given a native project root, that project's
 * `salp/.local/` directory.
 */
export async function requestStorage(
  rootPath?: string,
  areas?: StorageArea[]
): Promise<StorageEntry[]> {
  const { entries } = await vanillaService({
    domain: 'storage',
    request: { type: 'list', rootPath, areas }
  })
  return measureBrowserEntries(entries)
}

/**
 * The installed release an edition and version select, as catalog reads
 * resolve it, and the largest release ZIP the service installs.
 */
export async function requestVanillaStatus(
  options: VanillaCatalogOptions = {}
): Promise<VanillaStatus> {
  return servicePayload(
    await vanillaService({
      domain: 'vanilla',
      request: {
        type: 'status',
        edition: options.edition ?? 'stable',
        version: options.version?.trim() || null
      }
    })
  )
}

/** Remove one storage entry by its `id`; caches download or rebuild again when next needed. */
export async function removeStorage(id: string, rootPath?: string): Promise<void> {
  // The IDE owns its browser databases; the service owns files.
  const database = browserDatabaseOf(id)
  if (database) return clearBrowserDatabase(database)
  await vanillaService({ domain: 'storage', request: { type: 'remove', id, rootPath } })
}

/** Published full archives; metadata only, never installs a release. */
export async function requestVanillaReleases() {
  return (await vanillaService({ domain: 'vanilla', request: { type: 'releases' } })).releases
}

/** Installs are serialized by the service, so an archive install reports whichever release it resolved. */
async function installing<T>(
  release: { edition: MinecraftEdition; version: string } | null,
  work: () => Promise<T>,
  onProgress?: (progress: VanillaDownloadProgress) => void
): Promise<T> {
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async () => {
    try {
      const { progress } = await vanillaService({
        domain: 'vanilla',
        request: { type: 'progress' }
      })
      if (
        active &&
        progress &&
        (!release || (progress.edition === release.edition && progress.version === release.version))
      )
        onProgress?.(progress)
    } catch {
      /* The installation request owns errors. */
    }
    if (active)
      timer = setTimeout(() => {
        void poll()
      }, 200)
  }
  if (release) onProgress?.({ ...release, phase: 'resolving', completed: 0, total: 0 })
  if (onProgress)
    timer = setTimeout(() => {
      void poll()
    }, 100)
  try {
    return await work()
  } finally {
    active = false
    clearTimeout(timer)
  }
}

/** Explicit user installation; all other catalog and file requests are local. */
export async function downloadVanillaRelease(
  edition: MinecraftEdition,
  version: string,
  onProgress?: (progress: VanillaDownloadProgress) => void
): Promise<VanillaCatalog> {
  const result = await installing(
    { edition, version },
    () => vanillaService({ domain: 'vanilla', request: { type: 'download', edition, version } }),
    onProgress
  )
  return servicePayload(result)
}
