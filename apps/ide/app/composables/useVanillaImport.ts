import { createEffect, createSignal } from '@solidjs/signals'
import { isTextFilePath } from '@salpland/ide-runtime/browser'
import type { FeatureGroup, VanillaCatalog, VanillaVersion } from '@salpland/ide-runtime/protocol'
import type { AssetKind } from '@salpland/asset-source'
import type { SidebarVanillaImport, SidebarVanillaImportSnapshot } from '~/shared/sidebarHost'
import {
  planVanillaImport,
  vanillaImportSources,
  vanillaImportWrites,
  vanillaPickerFiles,
  type VanillaImportMode
} from '~/shared/vanillaImport'
import {
  loadVanillaCatalog,
  readVanillaFile,
  vanillaFeatureGroup,
  vanillaSourceOptions,
  type VanillaSourceOptions
} from '~/shared/vanillaSource'
import { taskProgress } from '~/shared/taskProgress'
import { vanillaPacks, type VanillaPacks, type VanillaPacksStatus } from '~/shared/vanillaPacks'
import { mapConcurrent } from '@salpland/task-queue'
import { applyAuthoredFeaturePlan, authoredPublishOptions } from '~/utils/authoredFeaturePlan'
import { authoredCreateConflicts, createAuthoredPlanCapture } from '~/utils/authoredPlanCapture'
import type { NotificationSink } from '~/utils/notifications'
import {
  captureProjectOperation,
  type CaptureFileChangeNotifications,
  type ProjectOperation
} from '~/utils/projectOperation'
import type { IdeDocuments } from './useIdeDocuments'

export type VanillaImportSource = {
  /** Whether the release chosen in settings is installed; absent skips the check. */
  status?(): Promise<VanillaPacksStatus>
  catalog(options: VanillaSourceOptions): Promise<VanillaCatalog>
  featureGroup(version: VanillaVersion, path: string): Promise<FeatureGroup>
  file(version: VanillaVersion, path: string): Promise<Uint8Array>
}

export type VanillaImportOptions = {
  currentProject(): import('@salpland/ide-runtime/protocol').OpenedProject | null
  documents: IdeDocuments
  packRoots(): Record<string, string>
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange(change: { path: string; kind: AssetKind; content?: Uint8Array }): void
  scheduleWatchBuild(): void
  markProjectIndexDirty(): void
  refreshGitStatus?: () => Promise<unknown>
  toast: NotificationSink
  /** Called with the written paths once the import was published. */
  imported?(paths: readonly string[]): void
  source?: VanillaImportSource
  /** The shared vanilla packs state and install request. */
  packs?: Pick<VanillaPacks, 'state' | 'request' | 'canDownload'>
}

const defaultSource: VanillaImportSource = {
  status: () => vanillaPacks.refresh(),
  catalog: loadVanillaCatalog,
  featureGroup: vanillaFeatureGroup,
  file: readVanillaFile
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const emptyCatalog = { loading: false, missing: false, error: null, version: null, files: [] }

function closed(): Omit<SidebarVanillaImportSnapshot, 'packs'> {
  return {
    open: false,
    mode: 'file',
    stage: 'pick',
    catalog: emptyCatalog,
    selection: null,
    review: { loading: false, error: null, entries: [] },
    overwrite: false,
    pending: false,
    error: null
  }
}

/** Imports vanilla files and feature groups into the project captured when the picker opened. */
export function useVanillaImport(options: VanillaImportOptions): SidebarVanillaImport {
  const source = options.source ?? defaultSource
  let accepted = closed()
  const [state, publish] = createSignal(accepted)
  const update = (patch: Partial<SidebarVanillaImportSnapshot>) => {
    accepted = { ...accepted, ...patch }
    publish(accepted)
  }
  let operation: ProjectOperation | null = null
  let capture: ReturnType<typeof createAuthoredPlanCapture> | null = null
  let catalog: VanillaCatalog | null = null
  let catalogRequest = 0
  let reviewRequest = 0
  let selectedPaths: string[] = []
  const current = () => !!operation?.isCurrent()
  const packs = options.packs ?? vanillaPacks
  /** Whether the open picker shows the missing state and could list files now. */
  const awaitingPacks = () =>
    current() && !accepted.pending && accepted.stage === 'pick' && accepted.catalog.missing

  function close() {
    catalogRequest++
    reviewRequest++
    operation = null
    capture = null
    catalog = null
    selectedPaths = []
    accepted = closed()
    publish(accepted)
  }

  /** Always the release chosen in Vanilla Packs settings. */
  async function loadCatalog() {
    const request = ++catalogRequest
    reviewRequest++
    catalog = null
    capture = null
    update({
      stage: 'pick',
      selection: null,
      review: { loading: false, error: null, entries: [] },
      catalog: { ...emptyCatalog, loading: true },
      error: null
    })
    try {
      const status = await source.status?.()
      if (request !== catalogRequest || !current()) return
      if (status && status.kind !== 'installed') {
        if (status.kind === 'error') throw new Error(status.message)
        update({ catalog: { ...emptyCatalog, missing: true } })
        return
      }
      const loaded = await source.catalog(vanillaSourceOptions())
      if (request !== catalogRequest || !current()) return
      catalog = loaded
      update({
        catalog: {
          ...emptyCatalog,
          version: { ...loaded.version },
          files: vanillaPickerFiles(loaded.files, accepted.mode)
        }
      })
    } catch (cause) {
      if (request === catalogRequest && current())
        update({ catalog: { ...emptyCatalog, error: message(cause) } })
    }
  }

  // An install from anywhere (the dialog's retry, Settings, the sidebar)
  // fills a picker that is showing the missing state.
  createEffect(
    () => packs.state().status.kind,
    kind => {
      if (kind === 'installed' && awaitingPacks()) void loadCatalog()
    },
    { defer: true }
  )

  function open(mode: VanillaImportMode) {
    if (accepted.pending && current()) return
    close()
    operation = captureProjectOperation(options.currentProject, options.documents)
    if (!operation) return
    update({ open: true, mode })
    void loadCatalog()
  }

  async function selectPaths(paths: string[]) {
    const path = paths[0]
    if (!path) return
    const owner = operation,
      version = catalog?.version
    const available = new Set(accepted.catalog.files.map(file => file.path))
    if (
      !owner?.isCurrent() ||
      !version ||
      accepted.pending ||
      !paths.every(path => available.has(path))
    )
      return
    selectedPaths = [...paths]
    const request = ++reviewRequest
    const isCurrent = () => request === reviewRequest && owner === operation && owner.isCurrent()
    update({
      stage: 'review',
      selection: path,
      overwrite: false,
      error: null,
      review: { loading: true, error: null, entries: [] }
    })
    try {
      const group =
        accepted.mode === 'group' ? await owner.run(() => source.featureGroup(version, path)) : null
      if (!isCurrent()) return
      const reviewCapture = createAuthoredPlanCapture(owner, options.documents)
      const sources = [...new Set(paths.flatMap(path => vanillaImportSources(path, group)))]
      const roots = options.packRoots()
      const existing = new Set<string>()
      await mapConcurrent(
        planVanillaImport(sources, roots, () => false),
        16,
        async entry => {
          if (!entry.path) return
          for (const path of await authoredCreateConflicts(reviewCapture, options.documents, [
            entry.path
          ]))
            existing.add(path)
        }
      )
      if (!isCurrent()) return
      capture = reviewCapture
      update({
        review: {
          loading: false,
          error: null,
          entries: planVanillaImport(sources, roots, target => existing.has(target))
        }
      })
    } catch (cause) {
      if (isCurrent()) update({ review: { loading: false, error: message(cause), entries: [] } })
    }
  }

  async function confirm() {
    const owner = operation,
      reviewed = capture,
      version = catalog?.version,
      request = reviewRequest
    if (!owner?.isCurrent() || !reviewed || !version || accepted.pending || accepted.review.loading)
      return
    const writes = vanillaImportWrites(accepted.review.entries, accepted.overwrite)
    if (!writes.length) return
    const isCurrent = () => request === reviewRequest && owner === operation && owner.isCurrent()
    update({ pending: true, error: null })
    const task = taskProgress.start({
      label: `Import ${writes.length} vanilla files`,
      icon: 'download',
      detail: 'Reading vanilla files',
      completed: 0,
      total: writes.length * 3
    })
    let completed = 0
    try {
      const files = await mapConcurrent(writes, 16, async entry => {
        const bytes = await owner.run(() => source.file(version, entry.source))
        task.update({ completed: ++completed, detail: `Reading ${entry.source}` })
        return {
          path: entry.path,
          bytes,
          ...(isTextFilePath(entry.path)
            ? { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
            : {})
        }
      })
      if (!isCurrent()) return
      task.update({ detail: 'Validating project files' })
      await applyAuthoredFeaturePlan({
        operation: owner,
        capture: reviewed,
        writes: files,
        documents: options.documents,
        ...authoredPublishOptions(options),
        isCurrent,
        onProgress: (count, total) =>
          task.update({
            completed: writes.length + count,
            total: writes.length * 2 + total,
            detail: `Writing files · ${count} of ${total}`
          }),
        onPublishProgress: (count, total) =>
          task.update({
            completed: writes.length * 2 + count,
            total: writes.length * 2 + total,
            detail: `Updating workspace · ${count} of ${total}`
          })
      })
      if (!owner.isCurrent()) return
      const paths = files.map(file => file.path)
      close()
      options.imported?.(paths)
      options.toast.add({
        title:
          paths.length === 1 ? 'Imported 1 vanilla file' : `Imported ${paths.length} vanilla files`,
        description: `From Minecraft ${version.version}`,
        color: 'success',
        icon: 'i-lucide-package'
      })
    } catch (cause) {
      task.fail(cause)
      if (isCurrent()) update({ pending: false, error: message(cause) })
    } finally {
      task.finish()
      if (owner === operation && !owner.isCurrent()) close()
    }
  }

  return {
    async reviewFiles(version: VanillaVersion, paths: string[]) {
      if (accepted.pending && current()) throw new Error('Wait for the current import to finish')
      close()
      operation = captureProjectOperation(options.currentProject, options.documents)
      if (!operation) throw new Error('Open a project before importing files')
      catalog = { version, files: [...new Set(paths)].map(path => ({ path })) }
      update({
        open: true,
        mode: 'file',
        catalog: { ...emptyCatalog, version, files: catalog.files }
      })
      await selectPaths(catalog.files.map(file => file.path))
    },
    snapshot: () => {
      state()
      return {
        ...(current() ? accepted : closed()),
        packs: { state: packs.state(), canDownload: packs.canDownload() }
      }
    },
    open,
    close: () => {
      if (accepted.pending) update({ open: false })
      else close()
    },
    async requestPacks() {
      if (!current() || accepted.pending) return
      const installed = await packs.request()
      // The status effect usually reloaded already; a host without a reactive
      // status still gets its files.
      if (typeof installed === 'object' && awaitingPacks()) void loadCatalog()
    },
    retry() {
      if (!current() || accepted.pending) return
      if (accepted.stage === 'review' && accepted.selection) void selectPaths(selectedPaths)
      else void loadCatalog()
    },
    select: path => {
      void selectPaths([path])
    },
    back() {
      if (!current() || accepted.pending) return
      reviewRequest++
      capture = null
      update({
        stage: 'pick',
        selection: null,
        overwrite: false,
        error: null,
        review: { loading: false, error: null, entries: [] }
      })
    },
    setOverwrite(value: boolean) {
      if (current() && !accepted.pending) update({ overwrite: value })
    },
    confirm
  }
}
