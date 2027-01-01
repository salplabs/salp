import { createFlowTab } from './flowContracts'
import { openSourceDocument } from '~/shared/documentOpeners'
import type { FileOpenerDefinition } from '~/shared/fileOpeners'

const ENTITY_FILE = /(?:^|\/)entities\/[^/]+\.jsonc?$/i

export const flowFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'flow',
    editorKinds: ['flow'],
    actionId: 'explorer.flow',
    label: 'Flow Editor',
    icon: 'i-lucide-git-branch',
    sourceAction: {
      id: 'flow.open',
      title: 'Open Flow Editor',
      category: 'Flow',
      keywords: ['flow', 'entity', 'component', 'event', 'graph']
    },
    supports: ({ fileType }) => fileType === 'entity',
    readsText: true,
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open Flow Editor',
        (input, documents) => {
          const path = input.path
          if (!ENTITY_FILE.test(path))
            throw new Error('Flow Editor only supports behavior-pack entity files.')
          documents.openSourceEditor(input, document =>
            createFlowTab({ path: document.path, documentId: document.id })
          )
        },
        request
      )
  }
]
