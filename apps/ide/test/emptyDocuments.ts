import { WorkspaceController } from '@salplabs/ide-core/workspace'
import type { IdeDocuments } from '~/files/useIdeDocuments'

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
  } as unknown as IdeDocuments
  return { controller, documents }
}
