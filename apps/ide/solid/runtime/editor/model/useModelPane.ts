import type { ModelResource } from '../../../../app/features/model/modelEditorResource'
import type { ModelPaneCallbacks, ModelPaneModel } from '../../../features/model/contracts'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useStudioPane } from '../studioPane'

type ModelProps = ReturnType<ModelPaneModel['props']>

/**
 * The pane for models. It opens once the project context and the preview resource are available.
 */
export function useModelPane(input: PaneAdapterInput) {
  const incoming = () => input.props() as Partial<ModelProps>
  const hasPreview = () => typeof incoming().previewResource?.begin === 'function'
  return useStudioPane(
    input,
    'model',
    ({ tab }) =>
      (tab.kind === 'model-edit' || tab.kind === 'model-preview') &&
      !!input.context() &&
      hasPreview(),
    (session, pane): ModelPaneModel => ({
      kind: session.tab.kind as ModelPaneModel['kind'],
      props: pane.props<ModelProps>(previous => {
        if (previous && !hasPreview()) return previous
        const props = incoming()
        return {
          path: String(props.path ?? session.tab.path),
          readonly: props.readonly === true,
          seedIdentifier: props.seedIdentifier ?? null,
          context: props.context ?? null,
          files: props.files ?? null,
          previewResource: props.previewResource!,
          animationPath: props.animationPath ?? null,
          initialTool: props.initialTool === 'animate' ? 'animate' : null,
          animateLaunchId: Number(props.animateLaunchId ?? 0),
          focusPart: props.focusPart ?? null,
          footerHints: props.footerHints ?? null
        }
      }),
      callbacks: pane.callbacks as () => ModelPaneCallbacks | undefined,
      commands: {
        ...pane.commands,
        resource: () =>
          session.resources.find(value => value.kind === 'collection') as ModelResource | undefined
      }
    })
  )
}
