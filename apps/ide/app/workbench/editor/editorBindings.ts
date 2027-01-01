import type { DocumentResource, PreviewResource } from '~/workbench/resources/editorResources'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'

/** The document that a session edits. */
export function documentResourceFor({ resources }: EditorSession): DocumentResource | undefined {
  return resources.find(resource => resource.kind === 'document') as DocumentResource | undefined
}

/** What a session previews with. `name` is a part of its identity, if there are several. */
export const previewResourceFor = <Viewer>({ resources }: EditorSession, name = '') =>
  resources.find(
    resource => resource.kind === 'preview' && resource.identity.includes(name)
  ) as PreviewResource<Viewer>
