import { createContext } from '@solidjs/signals'
import type { IdeDocuments } from '~/files/useIdeDocuments'

export const IdeDocumentsKey = createContext<IdeDocuments | null>(null, 'ide-documents')
