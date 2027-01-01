import { getContext } from '@solidjs/signals'
import { useIdePrefs } from '../../../../app/composables/useIdePrefs'
import { VoxelClipboardKey } from '../../../../app/shared/voxelClipboardModel'
import type { SpatialPaneModel, SpatialProps } from '../../../features/spatial/contracts'
import type { CreateSpatialSource } from '../../../../app/features/voxel-studio/adapters/spatialSource'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useStudioPane } from '../studioPane'

type Navigation = { onOpenPath?(path: string): void; onOpenSource?(path: string): void }

/** The pane for structures and worlds. */
export function useSpatialPane(input: PaneAdapterInput, createSource: CreateSpatialSource) {
  const clipboard = getContext(VoxelClipboardKey)
  const { worldRenderDistance, worldFarDistance } = useIdePrefs()
  return useStudioPane(
    input,
    'spatial',
    session => !!input.context() && ['world', 'structure'].includes(session.tab.kind),
    (session, pane): SpatialPaneModel => {
      const navigation = pane.callbacks as () => Navigation | undefined
      return {
        createSource,
        props: pane.props(() => {
          const incoming = input.props() as Partial<SpatialProps>
          return {
            kind: session.tab.kind as SpatialProps['kind'],
            path: String(incoming.path ?? session.tab.path),
            projectPath: incoming.projectPath,
            mode: incoming.mode,
            readonly: !!incoming.readonly,
            context: incoming.context ?? null,
            viewState: incoming.viewState ?? {},
            resource: incoming.resource,
            files: incoming.files ?? null,
            worldRenderDistance: worldRenderDistance(),
            worldFarDistance: worldFarDistance()
          }
        }),
        commands: {
          ...pane.commands,
          clipboard,
          persist: patch => pane.commands.updateViewState(draft => Object.assign(draft, patch)),
          openPath: path => navigation()?.onOpenPath?.(path),
          openSource: path => navigation()?.onOpenSource?.(path)
        }
      }
    }
  )
}
