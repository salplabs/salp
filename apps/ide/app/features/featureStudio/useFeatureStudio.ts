import { createSignal, onCleanup, type Accessor } from '@solidjs/signals'
import { identifierSlug, requestVanillaFeatureCatalog } from '@salplabs/ide-runtime/browser'
import type {
  FeatureCatalogEntry,
  FeatureGroup,
  OpenedProject
} from '@salplabs/ide-runtime/protocol'
import { vanillaPacks } from '~/shared/vanillaPacks'
import { readVanillaFile, vanillaFeatureGroup } from '~/shared/vanillaSource'
import type { ProjectFilePublisher } from '~/utils/projectFiles'
import { Cell } from '~/utils/cell'
import type { useIdeDocuments } from '~/composables/useIdeDocuments'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import type {
  CreatedFeature,
  FeatureBase,
  FeatureGenerator,
  FeaturePlan,
  FeatureVanillaSource
} from '~/shared/featurePlanning'
import type { FeatureThumbnails, Thumbnail } from '~/shared/preview/featureThumbnails'
import { createLateFeaturePlanner } from './lateFeaturePlanner'

/** An Explorer duplicate; `name` is absent for kinds without a display name. */
export type FeatureDuplicate = { identifier: string; name?: string; copyLinkedFiles: boolean }

type Documents = ReturnType<typeof useIdeDocuments>
type Workspace = ReturnType<typeof useProjectWorkspace>

export type FeatureStudioOptions = {
  workspace: Workspace
  documents: Documents
  publisher: ProjectFilePublisher
  packRoots: Accessor<Record<string, string>>
  projectNamespace: Accessor<string | null>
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
 * Plans and writes new features for the Create Feature tab and the Explorer's "Duplicate". Only one
 * feature is written at a time.
 */
export function useFeatureStudio(options: FeatureStudioOptions) {
  const creating = new Cell(false)
  function assertIdle() {
    if (creating.now)
      throw new Error('Another feature is being created. Try again when it finishes.')
  }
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
  const planner = createLateFeaturePlanner({
    project: options.workspace.currentProject,
    documents: options.documents,
    packRoots: options.packRoots,
    namespace,
    projectCatalog: options.projectFeatureCatalog,
    projectFeatureGroup: options.projectFeatureGroup,
    vanilla,
    publish: options.publisher,
    generators: options.generators
  })

  /** Writes a plan. Rejects with the reason if nothing was written. */
  async function write(
    plan: FeaturePlan,
    commit: { overwrite?: boolean } = {}
  ): Promise<CreatedFeature> {
    assertIdle()
    if (!plan.isCurrent())
      throw new Error('The project changed since this feature was planned. Plan it again.')
    creating.set(true)
    try {
      return await plan.commit({ overwrite: commit.overwrite === true })
    } catch (cause) {
      if (!plan.isCurrent()) throw new Error('The project changed while the feature was written.')
      throw cause
    } finally {
      creating.set(false)
    }
  }

  /**
   * Explorer "Duplicate <Feature>…": copy a project feature beside its
   * original through the same planner and write path.
   */
  async function duplicate(kind: string, path: string, input: FeatureDuplicate) {
    assertIdle()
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
    return write(result.plan)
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
    creating: () => creating.value,
    kinds: planner.kinds,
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
