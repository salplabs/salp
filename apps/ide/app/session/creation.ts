import { normalizeProjectPath } from '@salplabs/ide-runtime/browser'
import { DEFAULT_WORLD_DIRECTORY } from '@salplabs/ide-runtime/browser/shell'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import { createCreationDialog } from '~/runtime/creationDialog'
import type { TextureCreateDraft } from '~/shared/assets/textureCreateTarget'
import type {
  ExistingTextureSetMapSelection,
  TextureCreateInput,
  TextureSetupRequest
} from '~/shared/assets/textureCreation'
import type { NotificationSink } from '~/utils/notifications'
import { captureProjectOperation } from '~/utils/projectOperation'
import type {
  createProjectWorld,
  JigsawCreateInput,
  StructureCreateInput,
  WorldCreateInput
} from '~/utils/voxelCreation'
import type { Project } from './project'
import type { createWorldFolders } from './worlds'

const loadTextures = () => import('~/features/texture/createTextures')
const loadVoxels = () => import('~/utils/voxelCreation')
type Textures = Awaited<ReturnType<typeof loadTextures>>
type Voxels = Awaited<ReturnType<typeof loadVoxels>>

/** `name` is what the user already typed in the Explorer, or empty. */
type StructureRequest = { directory: string; name: string }
type JigsawRequest = { directory: string }
/**
 * Project worlds are created in a configured worlds folder, server worlds in the dedicated server.
 */
type WorldRequest = { directory: string; target: 'project' | 'server' }

/** The dialogs that create textures, structures and worlds. */
export function createCreation(options: {
  project: Project
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  publisher: ReturnType<typeof useIdePreviewServices>['publisher']
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  worldFolders: ReturnType<typeof createWorldFolders>
  editProjectConfig: Parameters<typeof createProjectWorld>[1]['editProjectConfig']
  toast: NotificationSink
  refreshExplorer(): void
  refreshServer(): Promise<unknown>
}) {
  const { publisher, fileOpeners, worldFolders, toast } = options
  const { workspace, documents } = options.project
  const { packRoots, projectNamespace: namespace } = options.projectCommands
  const shared = {
    project: workspace.project,
    capture: () => captureProjectOperation(workspace.currentProject, documents),
    toast,
    created: options.refreshExplorer
  }
  const target = { documents, publisher }
  const packName = () => namespace()?.trim() || workspace.project()?.name.trim() || null

  const texture = createCreationDialog<TextureCreateDraft, Textures>({
    ...shared,
    load: loadTextures,
    failure: () => ({ title: 'Texture creation failed', icon: 'i-lucide-image-off' })
  })
  const textureSetup = createCreationDialog<TextureSetupRequest, Textures>({
    ...shared,
    load: loadTextures,
    failure: () => ({ title: 'Texture-set setup failed', icon: 'i-lucide-boxes' })
  })
  const structure = createCreationDialog<StructureRequest, Voxels>({
    ...shared,
    load: loadVoxels,
    failure: () => ({ title: 'Could not create structure' })
  })
  const jigsaw = createCreationDialog<JigsawRequest, Voxels>({
    ...shared,
    load: loadVoxels,
    failure: () => ({ title: 'Could not create jigsaw structure' })
  })
  const world = createCreationDialog<WorldRequest, Voxels>({
    ...shared,
    load: loadVoxels,
    failure: () => ({ title: 'Could not create world' })
  })

  return {
    texture: {
      ...texture,
      packName,
      create(input: TextureCreateInput) {
        const name = packName()
        return texture.submit(async ({ createTexture }, { operation }) => {
          const { path, textureSetPath } = await createTexture(
            { operation, ...target },
            input,
            name
          )
          return () => fileOpeners.openWith('image', path, { split: false, textureSetPath })
        })
      }
    },
    textureSetup: {
      ...textureSetup,
      create: (maps: ExistingTextureSetMapSelection) =>
        textureSetup.submit(async ({ createTextureSet }, { request, operation }) => {
          const textureSetPath = await createTextureSet(
            { operation, ...target },
            { ...request, maps }
          )
          return () => fileOpeners.openWith('image', request.path, { split: false, textureSetPath })
        })
    },
    structure: {
      ...structure,
      show: (directory: string, name = '') =>
        structure.show({ directory: normalizeProjectPath(directory), name }),
      create(input: StructureCreateInput) {
        const behaviorRoot = packRoots().behaviorPack ?? 'BP'
        return structure.submit(async ({ createStructure }, { operation }) => {
          const path = await createStructure({ operation, ...target }, input, behaviorRoot)
          return () => fileOpeners.openWith('structure-edit', path, { preview: false })
        })
      }
    },
    jigsaw: {
      ...jigsaw,
      show: (directory: string) => jigsaw.show({ directory: normalizeProjectPath(directory) }),
      create: (input: JigsawCreateInput) =>
        jigsaw.submit(async ({ createJigsaw }, { operation }) => {
          const path = await createJigsaw({ operation, ...target }, input)
          return () => fileOpeners.openWith('structure-preview', path, { preview: true })
        })
    },
    world: {
      ...world,
      show: (directory: string) =>
        world.show({
          directory: normalizeProjectPath(
            directory || worldFolders.roots()[0] || DEFAULT_WORLD_DIRECTORY
          ),
          target: 'project'
        }),
      showServer: () => world.show({ directory: DEFAULT_WORLD_DIRECTORY, target: 'server' }),
      create: (input: WorldCreateInput) =>
        world.submit(async (code, { request, operation }) => {
          if (request.target === 'server') {
            await code.createServerWorld(operation.project, input)
            return () => void options.refreshServer()
          }
          const path = await code.createProjectWorld(
            operation,
            {
              publisher,
              editProjectConfig: options.editProjectConfig,
              worldRoots: worldFolders.roots,
              refreshWorldRoots: worldFolders.refresh
            },
            input
          )
          return () => fileOpeners.openWorldPreviewFile(path)
        })
    }
  }
}
