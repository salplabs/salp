import { describe, expect, it } from 'vitest'
import { controlHints } from './controls'

describe('controlHints', () => {
  it('turns groups into uniquely identified, grouped hints that keep their order', () => {
    const hints = controlHints(
      [
        {
          label: 'Camera',
          rows: [
            { label: 'Fly', keys: ['W', 'A'] },
            { label: 'Zoom', keys: ['Wheel'] }
          ]
        },
        { label: 'Tools', rows: [{ label: 'Brush', keys: ['B'] }] }
      ],
      'studio'
    )
    expect(hints).toEqual([
      { id: 'studio.0.0', label: 'Fly', keys: ['W', 'A'], group: 'Camera' },
      { id: 'studio.0.1', label: 'Zoom', keys: ['Wheel'], group: 'Camera' },
      { id: 'studio.1.0', label: 'Brush', keys: ['B'], group: 'Tools' }
    ])
  })
})
