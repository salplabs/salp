import { controllerSide } from './controllerFiles'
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
      keywords: [
        'flow',
        'entity',
        'component',
        'event',
        'graph',
        'animation',
        'controller',
        'state'
      ]
    },
    supports: ({ fileType }) => fileType === 'entity' || !!controllerSide(fileType),
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open Flow Editor',
        (input, documents) => {
          const path = input.path
          const side = controllerSide(request.fileType)
          if (!side && !ENTITY_FILE.test(path))
            throw new Error('Flow Editor supports behavior entities and animation controllers.')
          const controllerFocus =
            side && request.focusPart?.kind === 'controller'
              ? { id: request.focusPart.id }
              : undefined
          const opened = documents.openSourceEditor(input, document =>
            createFlowTab({
              controllerFocus,
              controllerSide: side,
              path: document.path,
              documentId: document.id
            })
          )
          if (controllerFocus) opened.tab.controllerFocus = controllerFocus
        },
        request
      )
  }
]
