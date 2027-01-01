import { emptyActionAdapter } from './editorActionAdapters'
import type { SessionDefinition } from './editorDefinitions'
import { createAudioSession, createDiffSession, createFileSession } from './editorSessionFactories'
import type { IdeDiffTab, IdeFileTab, IdeMediaTab } from '~/workbench/tabs/ideTabs'

export const fileSessionDefinition = {
  kind: 'file',
  createViewState: () => ({ cursor: { line: 1, column: 1 } }),
  createSession: createFileSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<IdeFileTab>

export const audioSessionDefinition = {
  kind: 'audio',
  createViewState: () => ({ currentTime: 0 }),
  createSession: createAudioSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<IdeMediaTab>

export const diffSessionDefinition = {
  kind: 'diff',
  createViewState: () => ({}),
  createSession: createDiffSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<IdeDiffTab>
