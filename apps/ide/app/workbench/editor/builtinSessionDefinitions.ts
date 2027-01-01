import { emptyActionAdapter } from './editorActionAdapters'
import { type SessionDefinition } from './editorDefinitions'
import { createAudioSession, createDiffSession, createFileSession } from './editorSessionFactories'
import { recoveryTabInput, restoreWithBytes } from './editorTabRecovery'
import {
  createFileTab,
  createMediaTab,
  type IdeDiffTab,
  type IdeFileTab,
  type IdeMediaTab
} from './ideTabs'
import { mimeForPath } from './mediaKinds'

export const fileSessionDefinition: SessionDefinition<IdeFileTab> = {
  kind: 'file',
  createViewState: () => ({ cursor: { line: 1, column: 1 } }),
  createSession: createFileSession,
  recovery: {
    restoreTab: (stored, context) => {
      const input = recoveryTabInput(stored)
      return context.isCurrent() && input ? createFileTab(input) : null
    }
  },
  actionAdapter: emptyActionAdapter
}

export const audioSessionDefinition: SessionDefinition<IdeMediaTab> = {
  kind: 'audio',
  createViewState: () => ({ currentTime: 0 }),
  createSession: createAudioSession,
  recovery: {
    restoreTab: async (stored, context) => {
      const input = recoveryTabInput(stored)
      if (!input || !context.isCurrent()) return null
      const mime = mimeForPath(input.path)
      const empty = createMediaTab({ ...input, kind: 'audio', objectUrl: '', mime })
      return restoreWithBytes(empty, context, (tab, bytes) => {
        tab.objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(bytes).buffer], { type: mime })
        )
      })
    },
    releaseTab: tab => {
      if (tab.objectUrl.startsWith('blob:')) URL.revokeObjectURL(tab.objectUrl)
    }
  },
  actionAdapter: emptyActionAdapter
}

export const diffSessionDefinition: SessionDefinition<IdeDiffTab> = {
  kind: 'diff',
  createViewState: () => ({}),
  createSession: createDiffSession,
  actionAdapter: emptyActionAdapter
}
