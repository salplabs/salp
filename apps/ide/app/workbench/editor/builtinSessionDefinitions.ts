import { emptyActionAdapter } from './editorActionAdapters'
import type { SessionDefinition } from './editorDefinitions'
import { createAudioSession, createDiffSession, createFileSession } from './editorSessionFactories'
import type { IdeDiffTab, IdeFileTab, IdeMediaTab } from '~/workbench/tabs/ideTabs'

export const fileSessionDefinition: SessionDefinition<IdeFileTab> = {
  kind: 'file',
  createViewState: () => ({ cursor: { line: 1, column: 1 } }),
  createSession: createFileSession,
  actionAdapter: emptyActionAdapter
}

export const audioSessionDefinition: SessionDefinition<IdeMediaTab> = {
  kind: 'audio',
  createViewState: () => ({ currentTime: 0 }),
  createSession: createAudioSession,
  actionAdapter: emptyActionAdapter
}

export const diffSessionDefinition: SessionDefinition<IdeDiffTab> = {
  kind: 'diff',
  createViewState: () => ({}),
  createSession: createDiffSession,
  actionAdapter: emptyActionAdapter
}
