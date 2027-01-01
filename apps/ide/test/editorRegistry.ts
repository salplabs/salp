import { editorCatalog } from './editors'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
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
  initial: readonly SessionDefinition[] = editorCatalog().list()
) {
  return new TestEditors(initial)
}

class TestEditors extends EditorCatalog {
  private readonly sessions: Map<string, SessionDefinition>

  constructor(initial: readonly SessionDefinition[]) {
    super(editorCatalog().definitions)
    this.sessions = new Map(initial.map(definition => [definition.kind, definition]))
  }
  register(definition: SessionDefinition) {
    this.sessions.set(definition.kind, definition)
  }
  override get(kind: SessionDefinition['kind']) {
    const definition = this.sessions.get(kind)
    if (!definition) throw new Error('No editor definition registered for ' + kind)
    return definition
  }
  override list() {
    return [...this.sessions.values()]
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
