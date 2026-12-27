import { describe, expect, it } from 'vitest'
import { listIdeEditorDefinitions } from './ideComposition'

describe('editor definitions', () => {
  it('registers every supported editor kind', () => {
    expect(
      listIdeEditorDefinitions()
        .map(definition => definition.type)
        .sort()
    ).toEqual([
      'agent',
      'agent-review',
      'audio',
      'create-feature',
      'dialogue',
      'diff',
      'extension-view',
      'file',
      'flow',
      'image',
      'json-form',
      'model-edit',
      'model-preview',
      'particle-edit',
      'particle-preview',
      'server-block-preview',
      'server-entity-preview',
      'structure',
      'world'
    ])
  })
})
