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
    supports: ({ fileType }) =>
      fileType === 'entity' || fileType === 'animation' || !!controllerSide(fileType),
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open Flow Editor',
        (input, documents) => {
          const path = input.path
          const side = controllerSide(request.fileType)
          const serverTimeline = request.fileType === 'animation'
          if (!side && !serverTimeline && !ENTITY_FILE.test(path))
            throw new Error(
              'Flow Editor supports behavior entities, animation controllers and server animations.'
            )
          const controllerFocus =
            request.focusPart &&
            ((side && request.focusPart.kind === 'controller') ||
              (serverTimeline && request.focusPart.kind === 'clip'))
              ? { id: request.focusPart.id }
              : undefined
          const opened = documents.openSourceEditor(input, document =>
            createFlowTab({
              serverTimeline,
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
