import type {
  FeatureCatalogEntry,
  FeatureGroup,
  OpenedProject,
  ProjectFileSystem
} from '@salplabs/ide-runtime/protocol'
import { createIdeDocuments } from '../app/composables/useIdeDocuments'
import { createLateFeaturePlanner } from '../app/features/featureStudio/lateFeaturePlanner'
import type { FeatureGenerator } from '../app/shared/featurePlanning'
import { createAgentFeatureHost } from '../app/workbench/agent/featureAgentHost'
import { captureProjectOperation } from '../app/utils/projectOperation'

type FeatureFixtures = {
  files: Record<string, Uint8Array>
  groups: Record<string, FeatureGroup>
  catalog?: Record<string, FeatureCatalogEntry[]>
}

/**
 * The production agent feature host and planner, with only the filesystem,
 * the project index and vanilla packs replaced by fixtures. `vanilla: null`
 * is a workspace without downloaded packs.
 */
export function testFeatureHost(
  fs: ProjectFileSystem,
  vanilla: FeatureFixtures | null,
  project: Omit<FeatureFixtures, 'files'> = { groups: {} },
  options: {
    packRoots?: { behaviorPack: string; resourcePack: string }
    generators?: readonly FeatureGenerator[]
  } = {}
) {
  const documents = createIdeDocuments()
  const session = { applyChanges: async () => {} }
  const opened = { id: 'test', name: 'Demo', fs, session } as unknown as OpenedProject
  const version = { edition: 'stable' as const, version: '1.21.50', revision: 'a'.repeat(40) }
  const planner = createLateFeaturePlanner({
    project: () => opened,
    documents,
    packRoots: () => options.packRoots ?? { behaviorPack: 'BP', resourcePack: 'RP' },
    namespace: () => 'demo',
    projectCatalog: async kind => project.catalog?.[kind] ?? [],
    projectFeatureGroup: async path => {
      const group = project.groups[path]
      if (!group) throw new Error(`No project group for ${path}`)
      return group
    },
    vanilla: {
      version: async () => (vanilla ? version : null),
      catalog: async (_version, kind) => vanilla?.catalog?.[kind] ?? [],
      featureGroup: async (_version, path) => {
        const group = vanilla?.groups[path]
        if (!group) throw new Error(`The vanilla release has no file ${path}`)
        return group
      },
      readBytes: async (_version, path) => {
        const bytes = vanilla?.files[path]
        if (!bytes) throw new Error(`Missing vanilla file ${path}`)
        return bytes
      }
    },
    publish: {
      captureFileChangeNotifications: () => async () => {},
      emitAssetChange() {},
      scheduleWatchBuild() {},
      markProjectIndexDirty() {}
    },
    generators: options.generators
  })
  const host = createAgentFeatureHost(planner, {
    documents,
    captureOperation: owns => captureProjectOperation(() => opened, documents, owns)
  })
  return { host, documents }
}
