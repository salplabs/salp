import { worldDirectoryFromConfigValue } from '@salplabs/ide-runtime/browser'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import type { EditorResourceHandle } from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import '~/features/voxel-studio/studioContracts'
import '~/features/texture/textureContracts'
import { voxelActionAdapter } from '~/features/voxel-studio/studioActions'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { createWorldPreviewResource, type WorldPreviewResource } from './worldResource'
import type { IdeWorldTab } from './worldContracts'

function createWorldPreviewSession(
  context: EditorSessionFactoryContext<IdeWorldTab>
): EditorSessionSetup {
  const { tab, resources } = context
  const { services } = resources
  const identity = `world:${normalizeDocumentPath(tab.path)}`
  const projectPath = services.project?.locationKey ?? ''
  const handle = resources.acquire(identity, () =>
    createWorldPreviewResource(identity, projectPath, tab.path, {
      isReadonly: resources.isReadonly,
      webRoot: services.webProjectRoot,
      webWorldRoots: async () => {
        const source = await services.readExternalText('config.json')
        if (!source) return ['worlds']
        try {
          const parsed = await services.parseJsonc(source)
          const values = (parsed as { worlds?: unknown }).worlds
          if (Array.isArray(values)) {
            const roots = values
              .filter((value): value is string => typeof value === 'string')
              .map(worldDirectoryFromConfigValue)
              .filter((value): value is string => value !== null)
            if (roots.length > 0) return [...new Set(roots)]
          }
        } catch {
          // Fall back to the conventional worlds/ root.
        }
        return ['worlds']
      }
    })
  ) as EditorResourceHandle<WorldPreviewResource>
  return { resources: [handle], context: services.contexts.texture }
}

export const worldActionAdapter = voxelActionAdapter('world')

export const worldSessionDefinition: SessionDefinition<IdeWorldTab> = {
  kind: 'world',
  createViewState: () => ({
    dimension: 'overworld'
  }),
  createSession: createWorldPreviewSession,
  controls: studioControlGroups,
  actionAdapter: worldActionAdapter
}
