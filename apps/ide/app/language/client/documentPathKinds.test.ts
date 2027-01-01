import { describe, expect, it } from 'vitest'
import { isFormattableDocumentPath, isJsonDocumentPath } from './documentPathKinds'

describe('documentPathKinds', () => {
  it('classifies JSON / mcfunction paths', () => {
    expect(isJsonDocumentPath('file:///pack/data.json')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/data.JSONC')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/entity.material')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/data.yaml')).toBe(false)
    expect(isFormattableDocumentPath('file:///BP/functions/tick%2Emcfunction')).toBe(true)
    expect(isFormattableDocumentPath('BP/%/tick.MCFUNCTION')).toBe(true)
    expect(isFormattableDocumentPath('RP/texts/en_US.lang')).toBe(false)
    expect(isFormattableDocumentPath('BP/functions/tick.mcfunction')).toBe(true)
    for (const ext of ['js', 'ts', 'jsx', 'tsx', 'cjs', 'mjs', 'cts', 'mts'])
      expect(isFormattableDocumentPath(`BP/scripts/main.${ext}`)).toBe(true)
  })
})
