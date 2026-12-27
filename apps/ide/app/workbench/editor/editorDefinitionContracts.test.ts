import { describe, expect, it } from 'vitest'

import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'

describe('editor definition contracts', () => {
  it('provides a session factory and action adapter for every editor kind', () => {
    const definitions = createEditorDefinitionRegistry().list()
    for (const definition of definitions) {
      expect(definition.createSession).toEqual(expect.any(Function))
      expect(definition.actionAdapter.getState).toEqual(expect.any(Function))
      expect(definition.actionAdapter.writeState).toEqual(expect.any(Function))
      expect(definition.actionAdapter.createGroups).toEqual(expect.any(Function))
    }
  })
})
