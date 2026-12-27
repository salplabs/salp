import type {
  EditorDefinition,
  EditorDefinitionRegistry
} from '../app/workbench/editor/editorDefinitions'
import { listIdeEditorDefinitions } from '../app/workbench/editor/ideComposition'

/** Mutable definitions are a test fixture; the application catalog has no registration API. */
export function createEditorDefinitionRegistry(
  initial: readonly EditorDefinition[] = listIdeEditorDefinitions(),
  ensure?: EditorDefinitionRegistry['ensure'],
  ensureRecovery?: EditorDefinitionRegistry['ensureRecovery']
) {
  const definitions = new Map(initial.map(definition => [definition.type, definition]))
  return {
    ensure,
    ensureRecovery,
    register(definition: EditorDefinition) {
      definitions.set(definition.type, definition)
    },
    get(kind: EditorDefinition['type']) {
      const definition = definitions.get(kind)
      if (!definition) throw new Error('No editor definition registered for ' + kind)
      return definition
    },
    list: () => [...definitions.values()]
  }
}

export function fileEditorStub() {
  return {
    type: 'file' as const,
    getProps: () => ({}),
    createViewState: () => ({}),
    actionAdapter: {
      getState: () => null,
      writeState: () => undefined,
      createGroups: () => []
    }
  }
}
