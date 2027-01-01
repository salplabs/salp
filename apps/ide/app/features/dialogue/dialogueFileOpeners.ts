import { createDialogueTab } from './dialogueContracts'
import { openSourceDocument } from '~/shared/documentOpeners'
import type { FileOpenerDefinition, FileOpenTarget } from '~/shared/fileOpeners'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

const isDialogue = ({ path, fileType }: FileOpenTarget) =>
  fileType === 'dialogue' || /(^|\/)dialogue\/[^/]+\.jsonc?$/i.test(normalizeDocumentPath(path))

export const dialogueFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'dialogue',
    editorKinds: ['dialogue'],
    actionId: 'explorer.dialogueStudio',
    label: 'Dialogue Studio',
    icon: 'i-lucide-messages-square',
    supports: isDialogue,
    opensByDefault: isDialogue,
    readsText: true,
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open Dialogue Studio',
        (input, documents) =>
          documents.openSourceEditor(input, document =>
            createDialogueTab({ path: document.path, documentId: document.id })
          ),
        request
      )
  }
]
