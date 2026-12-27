import { describe, expect, it } from 'vitest'
import {
  isFormattableDocumentPath,
  isJsonDocumentPath,
  isMcfunctionDocumentPath
} from './documentPathKinds'

describe('documentPathKinds', () => {
  it('classifies JSON / mcfunction paths without CodeMirror', () => {
    expect(isJsonDocumentPath('file:///pack/data.json')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/data.JSONC')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/entity.material')).toBe(true)
    expect(isJsonDocumentPath('file:///pack/data.yaml')).toBe(false)
    expect(isMcfunctionDocumentPath('BP/functions/tick.mcfunction')).toBe(true)
    expect(isFormattableDocumentPath('RP/texts/en_US.lang')).toBe(false)
    expect(isFormattableDocumentPath('BP/functions/tick.mcfunction')).toBe(true)
    for (const ext of ['js', 'ts', 'jsx', 'tsx', 'cjs', 'mjs', 'cts', 'mts'])
      expect(isFormattableDocumentPath(`BP/scripts/main.${ext}`)).toBe(true)
  })
})
