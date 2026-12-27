import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { EditorPaneRenderContext } from '~/workbench/editor/editorRegistry'

export function documentResourceFor(
  context: EditorPaneRenderContext
): DocumentResource<unknown> | undefined {
  return context.session.resources.find(resource => resource.kind === 'document') as
    | DocumentResource<unknown>
    | undefined
}
