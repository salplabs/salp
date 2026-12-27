import { describe, expect, it, vi } from 'vitest'
import { readStored, removeStored, writeStored, type PersistentStorage } from './persistentStorage'

function storage(): PersistentStorage {
  return {
    getItem: vi.fn(() => 'value'),
    setItem: vi.fn(),
    removeItem: vi.fn()
  }
}

describe('persistent storage boundary', () => {
  it('reads and writes through the provided storage', () => {
    const target = storage()
    expect(readStored(target, 'key')).toBe('value')
    writeStored(target, 'key', 'next')
    removeStored(target, 'key')
    expect(target.setItem).toHaveBeenCalledWith('key', 'next')
    expect(target.removeItem).toHaveBeenCalledWith('key')
  })

  it('turns storage failures into safe no-ops', () => {
    const target: PersistentStorage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      }
    }
    expect(readStored(target, 'key')).toBeNull()
    expect(() => writeStored(target, 'key', 'value')).not.toThrow()
    expect(() => removeStored(target, 'key')).not.toThrow()
  })
})
