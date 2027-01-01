import { createJsonFormTab } from './jsonFormContracts'
import { openSourceDocument } from '~/files/documentOpeners'
import type { FileOpenerDefinition } from '~/files/fileOpeners'

export const jsonFormFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'json-form',
    actionId: 'explorer.jsonForm',
    label: 'Visual Editor',
    icon: 'i-lucide-sliders-horizontal',
    sourceAction: {
      id: 'jsonForm.open',
      title: 'Open Visual Editor',
      category: 'Visual Editor',
      keywords: ['json', 'jsonc', 'visual', 'form', 'editor', 'settings']
    },
    supports: ({ path }) => /\.jsonc?$/i.test(path),
    readsText: true,
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open the Visual Editor',
        (input, documents) =>
          documents.openSourceEditor(input, document => createJsonFormTab({ path: document.path })),
        request
      )
  }
]
