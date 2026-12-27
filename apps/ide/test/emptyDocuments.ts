import { WorkspaceController } from '@salpland/ide-core/workspace'
import type { IdeDocuments } from '~/composables/useIdeDocuments'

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
    getResource: () => undefined,
    readResourceSource: async () => undefined
  } as unknown as IdeDocuments
  return { controller, documents }
}
