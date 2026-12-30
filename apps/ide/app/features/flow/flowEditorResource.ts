import { Cell } from '~/utils/cell'
import type { ReadonlyPort } from '~/runtime/ports'
import type {
  DocumentResource,
  ProjectResourceServices
} from '~/workbench/resources/editorResources'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { FLOW_LAYOUT_FILE } from '@salpland/editor-flow'

export type GenerationServices = Pick<
  ProjectResourceServices,
  'listFiles' | 'readText' | 'subscribeProjectChanges'
>
type FlowResourceState = { sourcePath: string; layoutKey: string }
export type FlowResource = ReturnType<typeof createResourceCollection<FlowResourceState>> & {
  generationServices: GenerationServices
  retainSource(path: string): DocumentResource<unknown>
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
  readOptionalLayout: () => Promise<string | undefined>,
  layoutPath = FLOW_LAYOUT_FILE,
  { readText, listFiles, subscribeProjectChanges }: GenerationServices = {}
): EditorResourceHandle<FlowResource> {
  const normalizedSource = normalizeDocumentPath(sourcePath)
  const identity = 'flow:' + normalizedSource
  return store.acquire(identity, () => {
    const source = acquireDocument(normalizedSource)
    const layout = acquireDocument(layoutPath, {
      load: readOptionalLayout,
      revert: async () => (await readOptionalLayout()) ?? ''
    })
    const sourceDocuments = { value: { source: source.resource, layout: layout.resource } }
    const related = new Map<string, ReturnType<typeof acquireDocument>>()
    const members = new Cell([source.resource, layout.resource])
    const retainSource = (path: string) => {
      const key = normalizeDocumentPath(path)
      if (key === normalizedSource) return source.resource
      const known = related.get(key)
      if (known) return known.resource
      const handle = acquireDocument(key)
      related.set(key, handle)
      members.set([...members.now, handle.resource])
      return handle.resource
    }
    const resource = createResourceCollection<FlowResourceState>(
      identity,
      () => members.now,
      () => {
        source.release()
        layout.release()
        for (const handle of related.values()) handle.release()
      },
      () => members.value
    )
    resource.setValue({ sourcePath: normalizedSource, layoutKey: normalizedSource.toLowerCase() })
    return Object.assign(resource, {
      sourceDocuments,
      retainSource,
      generationServices: { readText, listFiles, subscribeProjectChanges }
    })
  })
}
