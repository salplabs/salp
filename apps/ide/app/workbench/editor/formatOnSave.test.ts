import { describe, expect, it } from 'vitest'
import { formatOnSaveEnabled } from './formatOnSave'

describe('format-on-save policy', () => {
  it('keeps supported document preferences independent', () => {
    expect(formatOnSaveEnabled('BP/manifest.json', { json: true, jsonc: false })).toBe(true)
    expect(formatOnSaveEnabled('BP/entities/cow.jsonc', { json: true, jsonc: false })).toBe(false)
    expect(formatOnSaveEnabled('BP/entities/cow.jsonc', { json: false, jsonc: true })).toBe(true)
    expect(formatOnSaveEnabled('RP/materials/a.material', { json: false, jsonc: true })).toBe(true)
    expect(formatOnSaveEnabled('RP/materials/a.material', { json: true, jsonc: false })).toBe(false)
    expect(
      formatOnSaveEnabled('BP/functions/main.mcfunction', {
        json: false,
        jsonc: false,
        mcfunction: true
      })
    ).toBe(true)
    expect(
      formatOnSaveEnabled('BP/functions/main.mcfunction', {
        json: true,
        jsonc: true,
        mcfunction: false
      })
    ).toBe(false)
    expect(formatOnSaveEnabled('BP/scripts/main.ts', { json: true, jsonc: true })).toBe(false)
  })
})
