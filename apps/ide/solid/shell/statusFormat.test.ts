import { describe, expect, it } from 'vitest'
import { groupHints, relativeAge, serverPort } from './statusFormat'

describe('status formatting', () => {
  it('formats build age compactly', () => {
    expect([2_000, 30_000, 125_000, 3_700_000].map(relativeAge)).toEqual([
      'just now',
      '30s ago',
      '2m ago',
      '1h ago'
    ])
  })

  it('puts the active tool first and keeps other groups in order', () => {
    const groups = groupHints([
      { id: 'a', label: 'A', group: 'General' },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C', group: 'Camera' },
      { id: 'd', label: 'D', group: 'General' }
    ])
    expect(groups.map(group => [group.label, group.hints.map(hint => hint.id)])).toEqual([
      ['Active tool', ['b']],
      ['General', ['a', 'd']],
      ['Camera', ['c']]
    ])
  })

  it('reads the port of the first endpoint', () => {
    expect(serverPort(['192.168.1.5:19132'])).toBe('19132')
    expect(serverPort([])).toBeNull()
  })
})
