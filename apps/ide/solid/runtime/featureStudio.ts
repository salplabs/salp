import { createContext, onCleanup, setContext, untrack } from '@solidjs/signals'

import type { FeatureStudioDependencies } from './serviceContracts'
import type {
  FeatureBase,
  FeatureBaseRef,
  FeatureCreateRequest,
  FeaturePlan,
  FeatureSource
} from '~/shared/featurePlanning'
import type { FeatureResourceOption } from '../featureStudio/featureStudioContracts'
import { abortable } from '../featureStudio/featureCatalog'
import { createObjectUrlCache } from '~/shared/image/objectUrlCache'
import { vanillaPacks } from '~/shared/vanillaPacks'
import {
  projectPackRelativePath,
  vanillaPackRelativePath,
  vanillaProjectPath
} from '~/shared/vanillaPackPaths'
import { writeClipboardText } from '@salplabs/ui'

/** Thumbnails a session keeps as object URLs; older ones are revoked. */
const THUMBNAIL_URLS = 400

/** The session's Create Feature model; one per workbench, shown by its tab. */
export const FeatureStudioKey = createContext<FeatureStudioModel | null>(null, 'feature-studio')

export function createFeatureStudioModel(page: FeatureStudioDependencies) {
  const { featureStudio, library } = page
  const { studio } = featureStudio
  const urls = createObjectUrlCache(THUMBNAIL_URLS)
  onCleanup(() => urls.clear())

  async function projectResources(fileType: string): Promise<FeatureResourceOption[]> {
    const project = featureStudio.project()
    if (!project) return []
    const roots = featureStudio.packRoots()
    return (await featureStudio.listFiles(project))
      .filter(path => featureStudio.fileType(path) === fileType)
      .map(path => projectPackRelativePath(path, roots))
      .filter((path): path is string => !!path)
      .map(value => ({ value, source: 'project' as const }))
  }
  async function vanillaResources(fileType: string): Promise<FeatureResourceOption[]> {
    const catalog = await vanillaPacks.installedCatalog()
    if (!catalog) return []
    const roots = featureStudio.packRoots()
    const options: FeatureResourceOption[] = []
    for (const file of catalog.files) {
      // Classified as the project file it maps to, so both sources agree.
      const path = vanillaProjectPath(file.path, roots)
      if (path && featureStudio.fileType(path) === fileType)
        options.push({ value: vanillaPackRelativePath(file.path), source: 'vanilla' })
    }
    return options
  }

  async function listBases(kind: string, source: FeatureSource, signal: AbortSignal) {
    if (source === 'vanilla') {
      const status = await abortable(vanillaPacks.ensure(), signal)
      if (status.kind !== 'installed') return []
    }
    return studio.planner.list(kind, source, signal)
  }
  async function thumbnail(base: FeatureBase, signal: AbortSignal) {
    const image = await studio.thumbnail(base, signal)
    return image ? { url: urls.url(image.png), pixelated: image.pixelated } : null
  }
  /** Project and vanilla files of a file type, as pack paths such as `loot_tables/x.json`. */
  async function resources(fileType: string, signal: AbortSignal) {
    const [own, game] = await abortable(
      Promise.all([
        projectResources(fileType).catch(() => []),
        vanillaResources(fileType).catch(() => [])
      ]),
      signal
    )
    const seen = new Set(own.map(option => option.value))
    return [...own, ...game.filter(option => !seen.has(option.value))]
  }
  void vanillaPacks.ensure()

  const model = {
    /** Changes when the project changes, so drafts never cross projects. */
    ownerKey: () => library.workspace.project()?.id ?? null,
    /** Changes when the project's storage is activated again: unreadable pins are read again. */
    activation: () => featureStudio.pins?.activation(),
    kinds: () => studio.kinds(),
    /** A create is being written. */
    busy: () => featureStudio.creating,
    namespace: () => studio.namespace(),
    /** The project index revision: project base lists are valid for one. */
    revision: () => featureStudio.indexRevision(),
    /** Changes when thumbnails were dropped, such as after a file they read changed. */
    thumbnails: () => `${featureStudio.indexRevision()}:${studio.thumbnailRevision()}`,
    vanillaPacks,

    /** Requests to show a kind; one made earlier is delivered at once. */
    onOpen: featureStudio.onOpen,
    /** Shows a project or `__vanilla__` file beside the tab. */
    openFile: (path: string) => void featureStudio.openFile(path),
    // Memos start these. What the planner reads on the way is not what they follow.
    listBases: (kind: string, source: FeatureSource, signal: AbortSignal) =>
      untrack(() => listBases(kind, source, signal)),
    inspect: (base: FeatureBaseRef, signal: AbortSignal) =>
      untrack(() => studio.planner.inspect(base, signal)),
    /** Validates a draft: issues by field, or a plan with its files and conflicts. */
    plan: (request: FeatureCreateRequest, signal: AbortSignal) =>
      untrack(() => studio.planner.plan(request, signal)),
    /** Writes a plan; `overwrite` replaces files that exist. Rejects with why nothing was written. */
    async create(plan: FeaturePlan, overwrite?: boolean) {
      const created = await studio.write(plan, { overwrite: overwrite === true })
      featureStudio.created()
      // Its own files changed; their thumbnails render again.
      studio.forgetProjectPreviews()
      return created
    },
    thumbnail: (base: FeatureBase, signal: AbortSignal) => untrack(() => thumbnail(base, signal)),
    resources: (fileType: string, signal: AbortSignal) =>
      untrack(() => resources(fileType, signal)),
    /** What the live preview reads and draws with; null without previews. */
    preview: () =>
      untrack(() => {
        const { preview } = featureStudio
        return preview ? { context: preview.context(), drawers: preview.drawers } : null
      }),
    copyText: writeClipboardText,
    /** The bases pinned in a project, stored with it; absent where projects keep no pins. */
    readPins: featureStudio.pins?.read,
    updatePins: featureStudio.pins?.update
  }
  setContext(FeatureStudioKey, model)
  return model
}
export type FeatureStudioModel = ReturnType<typeof createFeatureStudioModel>
