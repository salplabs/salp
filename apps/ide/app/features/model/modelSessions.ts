import type { IdeModelPreviewTab, IdeModelEditTab } from './modelContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { acquireModelResource } from './modelEditorResource'
import { supportsModelEdit } from './modelKinds'

export function createModelEditSetup(
  context: EditorSessionFactoryContext<IdeModelEditTab>
): EditorSessionSetup {
  const tab = context.tab
  const { previewResource, sourceResource, services } = createSessionTools(context)
  const handle = acquireModelResource(
    tab.path,
    tab.animationPath ?? null,
    context.resources,
    sourceResource,
    services.publishOverlay
  )
  const geometrySource = supportsModelEdit(tab.path) ? [sourceResource(tab.path)] : []
  return {
    resources: [
      handle,
      ...geometrySource,
      previewResource(context.tab.kind, context.tab.path),
      acquireLinkedFiles(context)
    ],
    context: services.contexts.model
  }
}

export function createModelPreviewSession(
  context: EditorSessionFactoryContext<IdeModelPreviewTab>
): EditorSessionSetup {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  return {
    resources: [
      sourceResource(context.tab.path),
      previewResource(context.tab.kind, context.tab.path)
    ],
    context: services.contexts.model
  }
}
