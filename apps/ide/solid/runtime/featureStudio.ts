import { onCleanup, setContext } from '@solidjs/signals'
import { NativeFeatureStudioKey } from './featureStudioPane'

import type { FeatureStudioDependencies } from './serviceContracts'
import type {
  FeatureResourceOption,
  FeatureStudioCommands,
  FeatureStudioSnapshot
} from '../featureStudio/featureStudioContracts'
import { abortable } from '../featureStudio/featureCatalog'
import { createObjectUrlCache } from '~/shared/image/objectUrlCache'
import { vanillaPacks } from '~/shared/vanillaPacks'
import {
  projectPackRelativePath,
  vanillaPackRelativePath,
  vanillaProjectPath
} from '~/shared/vanillaPackPaths'
import { windowModel } from './windows/model'
import { writeClipboardText } from '@salpland/ui'

/** Thumbnails a session keeps as object URLs; older ones are revoked. */
const THUMBNAIL_URLS = 400

export function useNativeFeatureStudio(page: FeatureStudioDependencies) {
  const { featureStudio, library } = page
  const { studio } = featureStudio
  const state: FeatureStudioSnapshot = {
    get ownerKey() {
      return library.workspace.project()?.id ?? null
    },
    get kinds() {
      return studio.kinds()
    },
    get busy() {
      return featureStudio.creating
    },
    get namespace() {
      return studio.namespace()
    },
    get revision() {
      return featureStudio.indexRevision()
    },
    get thumbnails() {
      return `${featureStudio.indexRevision()}:${studio.thumbnailRevision()}`
    },
    get activation() {
      return featureStudio.pins?.activation()
    },
    vanilla: {
      get state() {
        return vanillaPacks.state()
      },
      get canDownload() {
        return vanillaPacks.canDownload()
      }
    }
  }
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

  const commands: FeatureStudioCommands = {
    onOpen: listener => featureStudio.onOpen(listener),
    openFile(path) {
      void featureStudio.openFile(path)
    },
    async listBases(kind, source, signal) {
      if (source === 'vanilla') {
        const status = await abortable(vanillaPacks.ensure(), signal)
        if (status.kind !== 'installed') return []
      }
      return studio.planner.list(kind, source, signal)
    },
    inspect: (base, signal) => studio.planner.inspect(base, signal),
    plan: (request, signal) => studio.planner.plan(request, signal),
    async create(plan, overwrite) {
      const created = await studio.write(plan, { overwrite: overwrite === true })
      featureStudio.created()
      // Its own files changed; their thumbnails render again.
      studio.forgetProjectPreviews()
      return created
    },
    requestVanillaPacks() {
      void vanillaPacks.request()
    },
    refreshVanillaPacks() {
      void vanillaPacks.refresh()
    },
    async thumbnail(base, signal) {
      const image = await studio.thumbnail(base, signal)
      return image ? { url: urls.url(image.png), pixelated: image.pixelated } : null
    },
    async resources(fileType, signal) {
      const [own, game] = await abortable(
        Promise.all([
          projectResources(fileType).catch(() => []),
          vanillaResources(fileType).catch(() => [])
        ]),
        signal
      )
      const seen = new Set(own.map(option => option.value))
      return [...own, ...game.filter(option => !seen.has(option.value))]
    },
    preview: () => {
      const preview = featureStudio.preview
      return preview ? { context: preview.context(), drawers: preview.drawers } : null
    },
    copyText: writeClipboardText,
    ...(featureStudio.pins
      ? { readPins: featureStudio.pins.read, updatePins: featureStudio.pins.update }
      : {})
  }
  void vanillaPacks.ensure()
  const model = windowModel(state, commands)
  setContext(NativeFeatureStudioKey, model)
  return model
}
