import { createContext } from '@solidjs/signals'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { IdeActivation } from './ideActivation'

export const IdeDocumentsKey = createContext<IdeDocuments | null>(null, 'ide-documents')
export const IdeActivationKey = createContext<IdeActivation | null>(null, 'ide-activation')
