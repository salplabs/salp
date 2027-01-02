import { describe, expect, it } from 'vitest'
import { isSalpLspLanguage, languageFromPath, lspLanguageIdFromPath } from './editorLanguage'

describe('editorLanguage path helpers', () => {
  it('maps common Bedrock and script extensions', () => {
    expect(languageFromPath('BP/entities/cow.json')).toBe('json')
    expect(languageFromPath('RP/materials/entity.material')).toBe('jsonc')
    expect(languageFromPath('RP/texts/en_US.lang')).toBe('lang')
    expect(languageFromPath('BP/functions/tick.mcfunction')).toBe('mcfunction')
    expect(languageFromPath('README.md')).toBe('markdown')
    expect(languageFromPath('docs/guide.markdown')).toBe('markdown')
    expect(lspLanguageIdFromPath('README.md')).toBe('markdown')
    expect(isSalpLspLanguage('markdown')).toBe(false)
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

it('discovers and colors an offline language without changing server routing', async () => {
  const { editorLanguages, setEditorLanguages, followEditorLanguages } =
    await import('~/extensions/languages')
  const { codeLanguage } = await import('./languages')
  const shader = {
    id: 'shader',
    extensions: ['.glsl'],
    lexer: { keywords: 'uniform', brackets: '{}', comments: { line: '//' as const } },
    indentation: { width: 3, increaseAfter: [':'] }
  }
  let changed = 0
  const stop = followEditorLanguages(() => changed++)
  try {
    setEditorLanguages([shader])
    expect(languageFromPath('sky.glsl', editorLanguages())).toBe('shader')
    expect(languageFromPath('sky.glsl', [])).toBe('plaintext')
    const language = codeLanguage('shader', editorLanguages())
    expect(language.indentUnit).toBe('   ')
    const { EditorDocument, singleSelection, mainRange } = await import('@salplabs/pegea')
    const { text } = new EditorDocument('sky: // background', language)
    const caret = mainRange(singleSelection(text.length))
    expect(language.newline!(text, caret, '   ', true)?.insert).toBe('\n   ')
    expect(language.scan).toBeDefined()
    expect(language.findBrackets).toBeDefined()
    expect(codeLanguage('shader', editorLanguages([shader]))).toBe(language)
    expect(codeLanguage('shader', [{ ...shader, lexer: { brackets: '(' } }]).name).toBe(
      'Plain text'
    )
  } finally {
    stop()
    setEditorLanguages([])
  }
  expect(changed).toBe(1)
})
