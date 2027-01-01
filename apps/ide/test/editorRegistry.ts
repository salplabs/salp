import type {
  SessionDefinition,
  EditorDefinitionRegistry
} from '~/workbench/editor/editorDefinitions'
import {
  agentReviewSessionDefinition,
  agentSessionDefinition
} from '~/workbench/agent/agentSessionDefinition'
import { featureStudioSessionDefinition } from '~/features/featureStudio/featureStudioSessionDefinition'
import { extensionSessionDefinition } from '~/extensions/uiExtensionTabs'
import {
  audioSessionDefinition,
  diffSessionDefinition,
  fileSessionDefinition
} from '~/workbench/editor/builtinSessionDefinitions'
import { editorCatalog } from '~/workbench/editor/editorCatalog'

export const workbenchSessionDefinitions: readonly SessionDefinition[] = [
  agentSessionDefinition,
  agentReviewSessionDefinition,
  featureStudioSessionDefinition,
  extensionSessionDefinition,
  fileSessionDefinition,
  audioSessionDefinition,
  diffSessionDefinition
]

/** Mutable definitions are a test fixture; the application catalog has no registration API. */
export function createEditorDefinitionRegistry(
  initial: readonly SessionDefinition[] = editorCatalog().list(),
  ensure?: EditorDefinitionRegistry['ensure']
) {
  const definitions = new Map(initial.map(definition => [definition.kind, definition]))
  return {
    ensure,
    register(definition: SessionDefinition) {
      definitions.set(definition.kind, definition)
    },
    get(kind: SessionDefinition['kind']) {
      const definition = definitions.get(kind)
      if (!definition) throw new Error('No editor definition registered for ' + kind)
      return definition
    },
    list: () => [...definitions.values()]
  }
}

export function fileEditorStub() {
  return {
    kind: 'file' as const,
    createViewState: () => ({}),
    actionAdapter: {
      getState: () => null,
      writeState: () => undefined,
      createGroups: () => []
    }
  }
}
