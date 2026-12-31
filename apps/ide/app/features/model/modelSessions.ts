import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { acquireModelResource } from './modelEditorResource'
import { supportsModelEdit } from './modelKinds'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

export function createModelEditSetup(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'model-edit')
    throw new Error('Model edit session factory received another tab kind.')
  const tab = context.tab
  const { previewResource, sourceResource, readExternalText, parseJson, services } =
    createSessionTools(context)
  const sourceDocument = (path: string) => {
    if (!path.startsWith('salp/animation-curves/'))
      return sourceResource(path, 'json', parseJson, undefined, undefined, false, true)
    const read = async (currentPath: string) => {
      try {
        return (await readExternalText(currentPath)) ?? ''
      } catch (cause) {
        if (hostErrorFromUnknown(cause).code === 'not-found') return ''
        throw cause
      }
    }
    return sourceResource(
      path,
      'json',
      source => (source ? parseJson(source) : null),
      read,
      read,
      false,
      true
    )
  }
  const handle = acquireModelResource(
    tab.path,
    tab.animationPath ?? null,
    context.resources,
    sourceDocument,
    services.publishOverlay
  )
  const geometrySource = supportsModelEdit(tab.path) ? [sourceDocument(tab.path)] : []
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
  const { sourceResource, previewResource, parseJson } = createSessionTools(context)
  return createSession(
    [
      sourceResource(context.tab.path, 'json', parseJson),
      previewResource(context.tab.kind, context.tab.path)
    ],
    context,
    'model'
  )
}
