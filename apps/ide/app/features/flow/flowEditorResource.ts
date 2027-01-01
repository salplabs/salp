import type { ReadonlyPort } from '~/workbench/resources/ports'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { FLOW_LAYOUT_FILE } from '@salplabs/editor-flow'

export type FlowResource = ReturnType<typeof createResourceCollection<never>> & {
  readonly sourceDocuments: ReadonlyPort<{ source: DocumentResource; layout: DocumentResource }>
}

/** Flow owns handles; source and shared sidecar own persistence and history. */
export function acquireFlowResource(
  sourcePath: string,
  store: EditorResourceRegistry,
  acquireDocument: (path: string) => EditorResourceHandle<DocumentResource>
): EditorResourceHandle<FlowResource> {
  const source = acquireDocument(normalizeDocumentPath(sourcePath))
  // Another file can be created at the path after the document has moved.
  const identity = `flow:${source.resource.identity}`
  const handle = store.acquire(identity, () => {
    const layout = acquireDocument(FLOW_LAYOUT_FILE)
    const sourceDocuments = { value: { source: source.resource, layout: layout.resource } }
    const resource = createResourceCollection<never>(
      identity,
      () => [source.resource, layout.resource],
      layout.release
    )
    return Object.assign(resource, { sourceDocuments })
  })
  return {
    ...handle,
    release() {
      handle.release()
      source.release()
    }
  }
}

/** The entity of a session, and where its cards are. */
export function flowDocumentsOf({ resources }: EditorSession) {
  const flow = resources.find(({ identity }) => identity.startsWith('flow:')) as FlowResource
  return flow.sourceDocuments.value
}
