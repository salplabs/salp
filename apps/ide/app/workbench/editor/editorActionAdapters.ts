import type { EditorActionAdapter, EditorViewState } from './editorDefinitions'
import { createRuntimeLocalActionGroups } from './localActionSources'

type StoredActionState = Record<string, unknown>

/** Feature view state persisted under `key`, or an empty record. */
export function storedActionState(viewState: EditorViewState, key: string): StoredActionState {
  const value = viewState[key]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as StoredActionState)
    : {}
}

export const emptyActionAdapter: EditorActionAdapter<null> = {
  getState: () => null,
  writeState: () => undefined,
  createGroups: context => createRuntimeLocalActionGroups(context)
}
