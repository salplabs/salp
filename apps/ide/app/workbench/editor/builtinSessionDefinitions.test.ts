import { workbenchSessionDefinitions } from '../../../test/editorRegistry'
import { describe, expect, it } from 'vitest'

describe('builtin workbench editor contracts', () => {
  it('keeps canonical session and recovery contracts independent of presentation', () => {
    expect(workbenchSessionDefinitions.map(definition => definition.kind)).toEqual([
      'agent',
      'agent-review',
      'create-feature',
      'extension-view',
      'file',
      'audio',
      'diff'
    ])
    for (const definition of workbenchSessionDefinitions) {
      expect(definition).not.toHaveProperty('component')
      expect(definition).not.toHaveProperty('getComponent')
    }
  })
})
