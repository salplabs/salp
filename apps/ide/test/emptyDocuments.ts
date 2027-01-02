import { WorkspaceController } from '@salplabs/ide-core/workspace'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'

export function createEmptyDocuments() {
  const controller = new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('Unexpected retain')
    },
    readText: async () => ''
  })
  const documents = {
    controller,
    resources: { forPath: () => [], within: () => [], documentsWithin: () => [] },
    getResource: () => undefined,
    readResourceSource: async () => undefined
  } as unknown as WorkspaceDocuments
  return { controller, documents }
}
