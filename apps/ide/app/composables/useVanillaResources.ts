import { isTextFilePath, requestInstalledVanillaCatalog } from '@salplabs/ide-runtime/browser'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type { VanillaVersion } from '@salplabs/ide-runtime/protocol'
import type { ReadonlyResourceHost } from '@salplabs/ide-extension-api'
import { readVanillaFile } from '~/shared/vanillaSource'
import { vanillaPacks, type VanillaPacks } from '~/shared/vanillaPacks'
import { vanillaImportTarget } from '~/shared/vanillaImport'
import { captureProjectOperation } from '~/utils/projectOperation'
import { createAuthoredPlanCapture } from '~/utils/authoredPlanCapture'
import { applyAuthoredFeaturePlan } from '~/utils/authoredFeaturePlan'
import type { VanillaImportOptions } from './useVanillaImport'

export function useVanillaResources(
  options: VanillaImportOptions & {
    reviewFiles?(version: VanillaVersion, paths: string[]): Promise<void>
    open(path: string, signal?: AbortSignal): Promise<void>
    /** The selected release's status; the shared vanilla packs by default. */
    selectedRelease?: Pick<VanillaPacks, 'ensure'>
  }
) {
  const versions = new Map<string, VanillaVersion>()
  const imports = new Map<string, Promise<void>>()
  async function importFile(resource: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('Import cancelled')
    const existing = imports.get(resource)
    if (existing) return existing
    const work = importNow(resource, signal)
    imports.set(resource, work)
    try {
      await work
    } finally {
      if (imports.get(resource) === work) imports.delete(resource)
    }
  }
  async function importNow(resource: string, signal?: AbortSignal): Promise<void> {
    const vanilla = parseVanillaResourcePath(resource)
    if (!vanilla) throw new Error('Not a vanilla file')
    const owner = captureProjectOperation(
      options.currentProject,
      options.documents,
      () => !signal?.aborted
    )
    if (!owner) throw new Error('Open a project before importing files')
    const path = vanillaImportTarget(vanilla.path, options.packRoots())
    if (!path) throw new Error('This project has no matching pack')
    const capture = createAuthoredPlanCapture(owner, options.documents)
    const before = await capture.capture(path)
    if (
      before.disk !== null ||
      before.document ||
      before.overlay ||
      options.documents.resources.forPath(path).length
    ) {
      throw new Error(
        `${path} already exists. Use the Vanilla File import dialog to review replacing it.`
      )
    }
    const bytes = await owner.run(() => readVanillaFile(vanilla.version, vanilla.path))
    await applyAuthoredFeaturePlan({
      ...options,
      operation: owner,
      capture,
      writes: [
        {
          path,
          bytes,
          ...(isTextFilePath(path)
            ? { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
            : {})
        }
      ],
      notify: options.captureFileChangeNotifications()
    })
    owner.assertCurrent()
    options.documents.adoptExternalPath(resource, path)
    options.imported?.([path])
  }
  const host: Omit<ReadonlyResourceHost, 'packsStatus' | 'PacksNotice'> = {
    /** Only the release the settings select, as the service resolves it. */
    async listPacks() {
      const status = await (options.selectedRelease ?? vanillaPacks).ensure()
      versions.clear()
      if (status.kind === 'error') throw new Error(status.message)
      if (status.kind !== 'installed') return []
      const { version } = status
      const id = `${version.edition}-${version.version}-${version.revision}`
      versions.set(id, version)
      const edition = version.edition === 'preview' ? 'Preview' : 'Stable'
      return [{ id, label: `Vanilla packs · ${edition} ${version.version}` }]
    },
    async listFiles(id) {
      const version = versions.get(id)
      if (!version) throw new Error('Refresh the installed pack list')
      const catalog = await requestInstalledVanillaCatalog(version)
      return catalog.files.map(file => ({ path: file.path, size: file.size }))
    },
    async openFile(id, path, signal) {
      const version = versions.get(id)
      if (!version) throw new Error('Refresh the installed pack list')
      await options.open(vanillaResourcePath(version, path), signal)
    },
    async importFiles(id, paths, signal) {
      const version = versions.get(id)
      if (!version || signal?.aborted) throw new Error('Refresh the installed pack list')
      if (!options.reviewFiles) throw new Error('Bulk import is unavailable')
      const owner = captureProjectOperation(
        options.currentProject,
        options.documents,
        () => !signal?.aborted
      )
      if (!owner) throw new Error('Open a project before importing files')
      const catalog = await requestInstalledVanillaCatalog(version)
      owner.assertCurrent()
      const files = new Set(catalog.files.map(file => file.path))
      const selected = [...new Set(paths)]
      if (signal?.aborted || !selected.length || !selected.every(path => files.has(path)))
        throw new Error('Choose files from this release')
      await options.reviewFiles(version, selected)
    },
    async importFile(id, path, signal) {
      const version = versions.get(id)
      if (!version) throw new Error('Refresh the installed pack list')
      await importFile(vanillaResourcePath(version, path), signal)
    }
  }
  return { importFile, host }
}
