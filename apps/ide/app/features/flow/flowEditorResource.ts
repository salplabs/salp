import type { ReadonlyPort } from '~/runtime/ports'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { FLOW_LAYOUT_FILE } from '@salpland/editor-flow'

type FlowResourceState = { sourcePath: string; layoutKey: string }
export type FlowResource = ReturnType<typeof createResourceCollection<FlowResourceState>> & {
  readonly sourceDocuments: ReadonlyPort<{
    source: DocumentResource<unknown> | null
    layout: DocumentResource<unknown> | null
  }>
}

/** Flow owns handles; source and shared sidecar own persistence and history. */
export function acquireFlowResource(
  sourcePath: string,
  store: EditorResourceRegistry,
  acquireDocument: (
    path: string,
    options?: {
      load?: () => Promise<string | undefined>
      revert?: () => Promise<string | undefined>
    }
  ) => EditorResourceHandle<DocumentResource<unknown>>,
  readOptionalLayout: () => Promise<string | undefined>
): EditorResourceHandle<FlowResource> {
  const normalizedSource = normalizeDocumentPath(sourcePath)
  const identity = 'flow:' + normalizedSource
  return store.acquire(identity, () => {
    const source = acquireDocument(normalizedSource)
    const layout = acquireDocument(FLOW_LAYOUT_FILE, {
      load: readOptionalLayout,
      revert: async () => (await readOptionalLayout()) ?? '{"version":1,"layouts":{}}\n'
    })
    const sourceDocuments = { value: { source: source.resource, layout: layout.resource } }
    const resource = createResourceCollection<FlowResourceState>(
      identity,
      () => [source.resource, layout.resource],
      () => {
        source.release()
        layout.release()
      }
    )
    resource.setValue({ sourcePath: normalizedSource, layoutKey: normalizedSource.toLowerCase() })
    return { ...resource, sourceDocuments }
  })
}
