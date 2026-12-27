import { describe, expect, it } from 'vitest'
import { workbenchEditorDefinitions } from './builtinEditorDefinitions'

describe('builtin workbench editor contracts', () => {
  it('keeps canonical session and recovery contracts independent of presentation', () => {
    expect(workbenchEditorDefinitions.map(definition => definition.type)).toEqual([
      'agent',
      'agent-review',
      'create-feature',
      'extension-view',
      'file',
      'audio',
      'diff'
    ])
    for (const definition of workbenchEditorDefinitions) {
      expect(definition.getProps).toBeTypeOf('function')
      expect(definition).not.toHaveProperty('component')
      expect(definition).not.toHaveProperty('getComponent')
    }
  })
})
