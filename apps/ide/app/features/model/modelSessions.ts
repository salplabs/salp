import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { acquireModelResource } from './modelEditorResource'
import { supportsModelEdit } from './modelKinds'

export function createModelEditSetup(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'model-edit')
    throw new Error('Model edit session factory received another tab kind.')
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
  return createSession(
    [
      handle,
      ...geometrySource,
      previewResource(context.tab.kind, context.tab.path),
      acquireLinkedFiles(context)
    ],
    context,
    'model'
  )
}

export function createModelPreviewSession(
  context: EditorSessionFactoryContext
): EditorSessionSetup {
  if (context.tab.kind !== 'model-preview')
    throw new Error('Model preview session factory received another tab kind.')
  const { sourceResource, previewResource } = createSessionTools(context)
  return createSession(
    [sourceResource(context.tab.path), previewResource(context.tab.kind, context.tab.path)],
    context,
    'model'
  )
}
