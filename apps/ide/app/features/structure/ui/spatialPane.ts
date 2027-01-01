import { getContext } from '@solidjs/signals'
import { useIdePrefs } from '~/settings/useIdePrefs'
import type { IdeStructureTab } from '../structureContracts'
import type {
  CreateSpatialSource,
  SpatialResource
} from '~/features/voxel-studio/adapters/spatialSource'
import type { IdeWorldTab } from '~/features/world/worldContracts'
import { VoxelClipboardKey } from '~/workbench/editor/voxelClipboardModel'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { studioPane } from '~/workbench/studio/ui/studioPane'
import type { SpatialPaneModel, SpatialProps } from './contracts'

/** The pane for structures or worlds. Both use the same studio. */
export function spatialPane<Resource extends SpatialResource>(
  pane: SessionPane<IdeStructureTab | IdeWorldTab>,
  createSource: CreateSpatialSource<Resource>
): PaneContent<SpatialPaneModel> {
  const clipboard = getContext(VoxelClipboardKey)
  const { worldRenderDistance, worldFarDistance } = useIdePrefs()
  const { session } = pane
  const { props, commands } = studioPane(pane, (): SpatialProps => {
    const { tab, readonly, viewState } = pane.context()
    return {
      kind: tab.kind,
      path: tab.path,
      ...(tab.kind === 'structure' && { mode: tab.mode, files: linkedFilesOf(session) }),
      readonly,
      context: editorSessionContext(session),
      viewState,
      // The session of both has a single resource of this kind.
      resource: session.resources.find(
        ({ kind, identity }) => kind === 'binary' || identity.startsWith('world:')
      ) as SpatialResource | undefined,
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
