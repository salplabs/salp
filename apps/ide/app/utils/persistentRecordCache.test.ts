import { memoryStorage as memory } from '../../test/memoryStorage'
import { describe, expect, it } from 'vitest'
import { createPersistentRecordCache } from './persistentRecordCache'

const validate = (value: unknown): { text: string } | null =>
  value && typeof value === 'object' && typeof Reflect.get(value, 'text') === 'string'
    ? { text: Reflect.get(value, 'text') }
    : null

describe('bounded persistent records', () => {
  it('clones records, persists LRU order and isolates keys across new cache instances', () => {
    const storage = memory()
    const create = () =>
      createPersistentRecordCache({ storage, storageKey: 'drafts', capacity: () => 2, validate })
    const cache = create()
    const first = { text: 'first' }
    cache.save('one', first)
    first.text = 'mutated'
    cache.save('two', { text: 'second' })
    const read = cache.load('one')!
    read.text = 'also mutated'
    cache.save('three', { text: 'third' })
    const restored = create()
    expect(restored.load('one')).toEqual({ text: 'first' })
    expect(restored.load('two')).toBeNull()
    expect(restored.load('three')).toEqual({ text: 'third' })
    restored.clear(key => key === 'one')
    expect(restored.stats().entries).toBe(1)
  })
  it('bounds encoded storage size and handles corrupt, invalid and denied storage safely', () => {
    const storage = memory()
    storage.setItem('drafts', '{broken')
    const cache = createPersistentRecordCache({
      storage,
      storageKey: 'drafts',
      capacity: () => 3,
      maxBytes: 180,
      validate
    })
    expect(cache.load('broken')).toBeNull()
    cache.save('one', { text: 'x'.repeat(50) })
    cache.save('two', { text: '🍊'.repeat(20) })
    expect(cache.load('one')).toBeNull()
    expect(cache.load('two')?.text).toBe('🍊'.repeat(20))
    expect(new TextEncoder().encode(storage.getItem('drafts')!).byteLength).toBeLessThanOrEqual(180)
    const denied = createPersistentRecordCache({
      storage: {
        getItem() {
          throw new Error('denied')
        },
        setItem() {
          throw new Error('denied')
        },
        removeItem() {
          throw new Error('denied')
        }
      },
      storageKey: 'drafts',
      capacity: () => 2,
      validate
    })
    expect(() => denied.save('one', { text: 'still in memory' })).not.toThrow()
    expect(denied.load('one')).toEqual({ text: 'still in memory' })
    cache.resize(0)
    expect(cache.stats().entries).toBe(0)
  })
})
