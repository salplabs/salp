import { worldDirectoryFromConfigValue } from '@salplabs/ide-runtime/browser'
import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { voxelActionAdapter } from '~/features/voxel-studio/studioActions'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { createWorldPreviewResource } from '../worldResource'
import { type IdeWorldTab } from '../worldContracts'
import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import { editorParts } from '~/workbench/editor/defineEditor'
import { SpatialEditor } from '~/features/structure/ui/SpatialEditor'
import { spatialPane } from '~/features/structure/ui/spatialPane'

import '~/features/voxel-studio/studioContracts'
import '~/features/texture/textureContracts'

function createWorldPreviewSession(context: EditorSessionFactoryContext<IdeWorldTab>) {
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
  )
  return { resources: [handle], context: services.contexts.texture }
}

export const worldActionAdapter = voxelActionAdapter('world')

export const worldSessionDefinition = {
  kind: 'world',
  createViewState: () => ({
    dimension: 'overworld'
  }),
  createSession: createWorldPreviewSession,
  controls: studioControlGroups,
  actionAdapter: worldActionAdapter
} satisfies SessionDefinition<IdeWorldTab>

export const worldParts = editorParts({
  session: worldSessionDefinition,
  createPane: pane => spatialPane(pane, createWorldStudioSource),
  component: SpatialEditor
})
