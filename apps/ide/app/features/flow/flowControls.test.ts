import { describe, expect, it } from 'vitest'
import { FLOW_SHORTCUT_GROUPS } from './flowCommandCatalog'
import { flowControlGroups } from './flowControls'

describe('flow controls', () => {
  it('mirrors every shortcut group and always provides keys', () => {
    const groups = flowControlGroups()
    expect(groups.map(group => group.label)).toEqual(FLOW_SHORTCUT_GROUPS.map(group => group.label))
    expect(
      groups
        .flatMap(group => group.rows)
        .every(row => Boolean(row.keybind) || (row.keys?.length ?? 0) > 0)
    ).toBe(true)
  })
})
