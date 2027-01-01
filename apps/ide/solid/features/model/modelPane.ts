import type {
  IdeModelEditTab,
  IdeModelPreviewTab
} from '../../../app/features/model/modelContracts'
import type { ModelResource } from '../../../app/features/model/modelEditorResource'
import type { ModelPreviewContext } from '../../../app/shared/preview/previewContext'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { studioPane } from '../studio/studioPane'
import type { ModelPaneCallbacks, ModelPaneModel } from './contracts'

/** The pane for models, which a preview only shows. */
export function modelPane(
  pane: SessionPane<IdeModelPreviewTab | IdeModelEditTab>
): PaneContent<ModelPaneModel> {
  const { session } = pane
  const studio = studioPane(pane, (): ReturnType<ModelPaneModel['props']> & ModelPaneCallbacks => {
    const { tab, readonly, actions } = pane.context()
    const edited = tab.kind === 'model-edit' ? tab : null
    return {
      path: tab.path,
      readonly,
      seedIdentifier: tab.seedIdentifier ?? null,
      context: editorSessionContext<ModelPreviewContext>(session),
      files: edited && linkedFilesOf(session),
      previewResource: previewResourceFor(session),
      animationPath: edited?.animationPath ?? null,
      initialTool: edited?.initialTool ?? null,
      animateLaunchId: edited?.animateLaunchId ?? 0,
      focusPart: edited?.focusPart ?? null,
      footerHints: (edited && actions.footerHints) ?? null,
      onSelectionChange: state => pane.emit({ type: 'state-change', state }),
      onStateChange: state => pane.emit({ type: 'state-change', state }),
      onOpenWith: (openerId, path, options) =>
        pane.emit({ type: 'open-with', openerId, path, split: true, options }),
      onOpenPath: path => pane.emit({ type: 'open-path', path, preview: false })
    }
  })
  return {
    open: () => ({
      ...studio,
      kind: session.tab.kind,
      commands: {
        ...studio.commands,
        resource: () =>
          session.resources.find(value => value.kind === 'collection') as ModelResource | undefined
      }
    })
  }
}
