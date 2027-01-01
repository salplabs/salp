import type {
  SessionDefinition,
  EditorDefinitionRegistry
} from '../app/workbench/editor/editorDefinitions'
import {
  agentReviewSessionDefinition,
  agentSessionDefinition
} from '../app/workbench/agent/agentSessionDefinition'
import { featureStudioSessionDefinition } from '../app/featureStudio/featureStudioSessionDefinition'
import { extensionSessionDefinition } from '../app/extensions/uiExtensionTabs'
import {
  audioSessionDefinition,
  diffSessionDefinition,
  fileSessionDefinition
} from '../app/workbench/editor/builtinSessionDefinitions'
import { editorCatalog } from '../app/workbench/editor/editorCatalog'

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
  ensure?: EditorDefinitionRegistry['ensure'],
  ensureRecovery?: EditorDefinitionRegistry['ensureRecovery']
) {
  const definitions = new Map(initial.map(definition => [definition.kind, definition]))
  return {
    ensure,
    ensureRecovery,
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
