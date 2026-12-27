import { describe, expect, it } from 'vitest'
import { releaseAll } from './resourceOwnership'

describe('resourceOwnership', () => {
  it('releases every handle and aggregates failures', () => {
    const released: string[] = []
    expect(() =>
      releaseAll([
        {
          release: () => {
            released.push('a')
            throw new Error('a')
          }
        },
        {
          release: () => {
            released.push('b')
            throw new Error('b')
          }
        }
      ])
    ).toThrow(AggregateError)
    expect(released).toEqual(['a', 'b'])
  })
})
