import { createSignal, onCleanup, type Accessor } from '@solidjs/signals'
import type { AssetKind } from '@salpland/asset-source'
import {
  identifierSlug,
  isTextFilePath,
  requestVanillaFeatureCatalog
} from '@salpland/ide-runtime/browser'
import type {
  FeatureCatalogEntry,
  FeatureGroup,
  OpenedProject
} from '@salpland/ide-runtime/protocol'
import { vanillaPacks } from '~/shared/vanillaPacks'
import { readVanillaFile, vanillaFeatureGroup } from '~/shared/vanillaSource'
import type { NotificationSink } from '~/utils/notifications'
import type { CaptureFileChangeNotifications } from '~/utils/projectOperation'
import { useDialogTask } from '~/composables/useDialogTask'
import type { useIdeDocuments } from '~/composables/useIdeDocuments'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import type { FeatureBase } from '~/shared/featurePlanning'
import type { FeatureThumbnails, Thumbnail } from '~/shared/preview/featureThumbnails'
import {
  createFeaturePlanner,
  type CreatedFeature,
  type FeatureGenerator,
  type FeaturePlan,
  type FeaturePlanner,
  type FeatureVanillaSource
} from './featurePlanner'

/** An Explorer duplicate; `name` is absent for kinds without a display name. */
export type FeatureDuplicate = { identifier: string; name?: string; copyLinkedFiles: boolean }

type Documents = ReturnType<typeof useIdeDocuments>
type Workspace = ReturnType<typeof useProjectWorkspace>

export type FeatureStudioOptions = {
  workspace: Workspace
  documents: Documents
  build: { scheduleWatchBuild: () => void }
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange: (change: { path: string; kind: AssetKind; content?: Uint8Array }) => void
  markProjectIndexDirty: () => void
  refreshGitStatus?: () => Promise<unknown>
  packRoots: Accessor<Record<string, string>>
  projectNamespace: Accessor<string | null>
  openExplorerFile: (path: string) => Promise<void> | void
  toast: NotificationSink
  /** Files connected to a project path by the project index. */
  projectFeatureGroup(path: string): Promise<FeatureGroup>
  /** Bases of a kind in the project index. */
  projectFeatureCatalog(kind: string): Promise<FeatureCatalogEntry[]>
  listFiles(project: OpenedProject): Promise<string[]>
  /** Vanilla access; defaults to the release chosen in settings. */
  vanilla?: FeatureVanillaSource
  generators?: readonly FeatureGenerator[]
  /** Feature thumbnails, shared with every other view that shows features. */
  thumbnails?: FeatureThumbnails
}

/**
 * The vanilla release chosen in settings, or null when none is downloaded.
 * Reads the settled status: asking does not rescan the packs, and
 * the planner settles it once per operation.
 */
function settingsVanillaSource(): FeatureVanillaSource {
  return {
    version: () => vanillaPacks.installedRelease(),
    catalog: requestVanillaFeatureCatalog,
    featureGroup: vanillaFeatureGroup,
    readBytes: readVanillaFile
  }
}

/**
 * Create Feature for the workbench: the planner, plus what the tab shows
 * around it (one create at a time, toasts, opening the new definition,
 * previews). Explorer Duplicate goes through the same planner.
 */
export function useFeatureStudio(options: FeatureStudioOptions) {
  const task = useDialogTask()
  const [thumbnailRevision, setThumbnailRevision] = createSignal(0)
  const stopThumbnails = options.thumbnails?.onInvalidate?.(() =>
    setThumbnailRevision(revision => revision + 1)
  )
  if (stopThumbnails) onCleanup(stopThumbnails)
  const vanilla = options.vanilla ?? settingsVanillaSource()
  const namespace = () => {
    const project = options.workspace.currentProject()
    return identifierSlug(options.projectNamespace() || project?.name || 'project') || 'project'
  }
  const planner: FeaturePlanner = createFeaturePlanner({
    project: options.workspace.currentProject,
    documents: options.documents,
    packRoots: options.packRoots,
    namespace,
    projectCatalog: options.projectFeatureCatalog,
    projectFeatureGroup: options.projectFeatureGroup,
    vanilla,
    publish: {
      captureFileChangeNotifications: options.captureFileChangeNotifications,
      emitAssetChange: options.emitAssetChange,
      scheduleWatchBuild: options.build.scheduleWatchBuild,
      markProjectIndexDirty: options.markProjectIndexDirty,
      refreshGitStatus: options.refreshGitStatus
    },
    generators: options.generators
  })

  /**
   * Write a plan, open its definition and report the result; null when it
   * was not written (the toast and `error` say why).
   */
  async function create(
    plan: FeaturePlan,
    commit: { overwrite?: boolean } = {}
  ): Promise<CreatedFeature | null> {
    try {
      const created = await write(plan, commit)
      if (isTextFilePath(created.primaryPath)) await options.openExplorerFile(created.primaryPath)
      options.toast.add({
        title: 'Feature created',
        description: `${created.displayName} (${created.identifier}): wrote ${created.files.length} file${created.files.length === 1 ? '' : 's'}.`,
        color: 'success',
        icon: 'i-lucide-file-plus'
      })
      return created
    } catch (cause) {
      if (!plan.isCurrent()) return null
      options.toast.add({
        title: 'Feature creation failed',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })
      return null
    }
  }

  /**
   * Write a plan, one at a time. Rejects with why nothing was written; the
   * Create Feature tab shows the result itself, so nothing opens or toasts.
   */
  async function write(
    plan: FeaturePlan,
    commit: { overwrite?: boolean } = {}
  ): Promise<CreatedFeature> {
    if (task.snapshot().pending)
      throw new Error('Another feature is being created. Try again when it finishes.')
    if (!plan.isCurrent())
      throw new Error('The project changed since this feature was planned. Plan it again.')
    let created: CreatedFeature | null = null
    let failure: string | null = null
    await task.run(
      async () => {
        created = await plan.commit({ overwrite: commit.overwrite === true })
      },
      message => {
        failure = message
      },
      plan.isCurrent
    )
    if (!created) throw new Error(failure ?? 'The project changed while the feature was written.')
    return created
  }

  /**
   * Explorer "Duplicate <Feature>…": copy a project feature beside its
   * original through the same planner and write path.
   */
  async function duplicate(kind: string, path: string, input: FeatureDuplicate) {
    if (task.snapshot().pending)
      throw new Error('Another feature is being created. Try again when it finishes.')
    const result = await planner.plan({
      kind,
      source: 'project',
      path,
      identifier: input.identifier,
      ...(input.name === undefined ? {} : { name: input.name }),
      copyLinkedFiles: input.copyLinkedFiles
    })
    if (!result.ok) throw new Error(result.issues.map(issue => issue.message).join('\n'))
    if (result.plan.conflicts.length)
      throw new Error(`Already in the project: ${result.plan.conflicts.join(', ')}`)
    return create(result.plan)
  }

  /**
   * A base's thumbnail, or null when it has none. Thumbnails belong to the
   * features (`featureThumbnails`); Create Feature only asks.
   */
  async function thumbnail(base: FeatureBase, signal?: AbortSignal): Promise<Thumbnail | null> {
    return (
      (await options.thumbnails?.thumbnail(
        { source: base.source === 'vanilla' ? 'vanilla' : 'project', path: base.path },
        signal
      )) ?? null
    )
  }

  return {
    planner,
    creating: task.pending,
    error: task.error,
    kinds: planner.kinds,
    create,
    write,
    duplicate,
    thumbnail,
    /** Project files changed; their previews render again. */
    forgetProjectPreviews: () => options.thumbnails?.invalidate(),
    /** Changes whenever thumbnails were dropped: shown ones ask again. */
    thumbnailRevision,
    namespace
  }
}

export type IdeFeatureStudio = ReturnType<typeof useFeatureStudio>
