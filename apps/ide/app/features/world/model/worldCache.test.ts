import { describe, expect, it } from 'vitest'
import type { WorldChunkOutcome } from '@salplabs/ide-runtime/protocol'
import { updateWorldChunkCache } from './worldCache'

function outcome(x: number): WorldChunkOutcome {
  return { x, z: 0, preview: undefined }
}

describe('world preview cache', () => {
  it('evicts the least recently streamed column', () => {
    const first = updateWorldChunkCache(new Map(), [outcome(0), outcome(1), outcome(2)], 3)
    const second = updateWorldChunkCache(first, [outcome(0), outcome(3)], 3)
    expect([...second.values()].map(chunk => chunk.x)).toEqual([2, 0, 3])
  })
})
