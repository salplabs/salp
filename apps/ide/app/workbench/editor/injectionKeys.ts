import { createContext } from '@solidjs/signals'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'

export const WorkspaceDocumentsKey = createContext<WorkspaceDocuments | null>(null, 'ide-documents')
