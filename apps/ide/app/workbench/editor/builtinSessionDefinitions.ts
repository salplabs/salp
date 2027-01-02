import { emptyActionAdapter } from './editorActionAdapters'
import type { SessionDefinition } from './editorDefinitions'
import { createAudioSession, createDiffSession, createFileSession } from './editorSessionFactories'
import type { DiffTab, FileTab, MediaTab } from '~/workbench/tabs/editorTabs'

export const fileSessionDefinition = {
  kind: 'file',
  createViewState: () => ({ cursor: { line: 1, column: 1 } }),
  createSession: createFileSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<FileTab>

export const audioSessionDefinition = {
  kind: 'audio',
  createViewState: () => ({ currentTime: 0 }),
  createSession: createAudioSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<MediaTab>

export const diffSessionDefinition = {
  kind: 'diff',
  createViewState: () => ({}),
  createSession: createDiffSession,
  actionAdapter: emptyActionAdapter
} satisfies SessionDefinition<DiffTab>
