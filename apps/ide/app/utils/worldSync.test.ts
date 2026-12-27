import { describe, expect, it } from 'vitest'
import { base64ToBytes } from '@salpland/ide-runtime/protocol'
import { syncActionLabel } from './worldSync'

describe('base64ToBytes', () => {
  it('decodes to the original bytes', () => {
    // "hello" -> base64
    expect(base64ToBytes('aGVsbG8=')).toEqual(Uint8Array.from([104, 101, 108, 108, 111]))
  })

  it('decodes an empty string to an empty array', () => {
    expect(base64ToBytes('')).toEqual(new Uint8Array(0))
  })
})

describe('syncActionLabel', () => {
  it('prefers Overwrite when the destination already exists', () => {
    expect(syncActionLabel({ direction: 'push', destinationExists: true })).toBe('Overwrite')
    expect(syncActionLabel({ direction: 'pull', destinationExists: true })).toBe('Overwrite')
  })

  it('falls back to the direction label otherwise', () => {
    expect(syncActionLabel({ direction: 'push', destinationExists: false })).toBe('Push')
    expect(syncActionLabel({ direction: 'pull', destinationExists: false })).toBe('Pull')
  })
})
