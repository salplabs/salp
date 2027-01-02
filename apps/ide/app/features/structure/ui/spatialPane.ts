import { getContext } from '@solidjs/signals'
import { useAppPrefs } from '~/settings/useAppPrefs'
import type {
  CreateSpatialSource,
  SpatialResource
} from '~/features/voxel-studio/adapters/spatialSource'
import { VoxelClipboardKey } from '~/workbench/editor/voxelClipboardModel'
import type { structureSessionDefinition } from './parts'
import type { worldSessionDefinition } from '~/features/world/ui/parts'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import type { PaneContent, PaneFor } from '~/workbench/editor/paneInput'
import { studioPane } from '~/workbench/studio/ui/studioPane'
import type { SpatialPaneModel, SpatialProps } from './contracts'

/** The pane for structures or worlds. Both use the same studio. */
export function spatialPane<Resource extends SpatialResource>(
  pane: PaneFor<typeof structureSessionDefinition | typeof worldSessionDefinition>,
  createSource: CreateSpatialSource<Resource>
): PaneContent<SpatialPaneModel> {
  const clipboard = getContext(VoxelClipboardKey)
  const { worldRenderDistance, worldFarDistance } = useAppPrefs()
  const { session } = pane
  const { props, commands } = studioPane(pane, (): SpatialProps => {
    const { tab, readonly, viewState } = pane.context()
    return {
      kind: tab.kind,
      path: tab.path,
      ...(tab.kind === 'structure' && { mode: tab.mode, files: linkedFilesOf(session) }),
      readonly,
      context: typeof session.context === 'function' ? session.context() : session.context,
      viewState,
      resource: session.resources.find(resource => resource.kind !== 'collection'),
      worldRenderDistance: worldRenderDistance(),
      worldFarDistance: worldFarDistance()
    }
  })
  return {
    open: () => ({
      // The cast is safe, because a tab of this kind always has a matching resource.
      createSource: createSource as CreateSpatialSource,
      props,
      commands: {
        ...commands,
        clipboard,
        persist: patch => pane.updateViewState(draft => Object.assign(draft, patch)),
        openPath: path => pane.emit({ type: 'open-path', path, preview: false }),
        openSource: path => pane.emit({ type: 'open-source', path })
      }
    })
  }
}
