import { describe, expect, it } from 'vitest'
import { studioControlGroups } from './studioControls'
import { STUDIO_TOOLS } from './ui/studioToolList'

describe('studio controls', () => {
  it('declares camera, building, selection and one row per tool', () => {
    const groups = studioControlGroups()
    expect(groups.map(group => group.label)).toEqual(['Camera', 'Building', 'Selection', 'Tools'])
    expect(groups[3]!.rows).toEqual(
      STUDIO_TOOLS.map(tool => ({ label: tool.label, keys: [tool.key] }))
    )
  })
})
