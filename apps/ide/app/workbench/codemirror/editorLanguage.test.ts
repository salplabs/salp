import { describe, expect, it } from 'vitest'
import { isSalpLspLanguage, languageFromPath, lspLanguageIdFromPath } from './editorLanguage'

describe('editorLanguage path helpers', () => {
  it('maps common Bedrock and script extensions without CodeMirror', () => {
    expect(languageFromPath('BP/entities/cow.json')).toBe('json')
    expect(languageFromPath('RP/materials/entity.material')).toBe('jsonc')
    expect(languageFromPath('RP/texts/en_US.lang')).toBe('lang')
    expect(languageFromPath('BP/functions/tick.mcfunction')).toBe('mcfunction')
    expect(languageFromPath('scripts/main.ts')).toBe('javascript')
    expect(lspLanguageIdFromPath('scripts/main.ts')).toBe('typescript')
    expect(isSalpLspLanguage('lang')).toBe(true)
    expect(isSalpLspLanguage('plaintext')).toBe(false)
  })

  it('routes YAML source to Salp', () => {
    for (const path of ['BP/entities/example.yaml', 'BP/entities/example.YML']) {
      expect(languageFromPath(path)).toBe('yaml')
      expect(lspLanguageIdFromPath(path)).toBe('yaml')
      expect(isSalpLspLanguage(lspLanguageIdFromPath(path))).toBe(true)
    }
  })
})
