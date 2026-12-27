import { expect, it } from 'vitest'
import {
  collectPreviewTranslationKeys,
  previewTranslationsForLocale,
  selectPreviewTranslation
} from './previewTranslationModel'

function entry(locale: string, value: string, uri = `file:///lang/${locale}.lang`) {
  return {
    locale,
    value,
    uri,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: value.length } }
  }
}

it('collects unique translation keys from nested rawtext values', () => {
  expect(
    collectPreviewTranslationKeys({
      rawtext: [
        { translate: 'z.last' },
        { with: { rawtext: [{ translate: 'a.first' }, { translate: 'z.last' }] } },
        { text: 'plain' }
      ]
    })
  ).toEqual(['a.first', 'z.last'])
})

it('prefers the requested locale, then en_US, then a deterministic locale', () => {
  const entries = [entry('fr_FR', 'Bonjour'), entry('en_US', 'Hello'), entry('de_DE', 'Hallo')]
  expect(selectPreviewTranslation(entries, 'de_DE')?.value).toBe('Hallo')
  expect(selectPreviewTranslation(entries, 'it_IT')?.value).toBe('Hello')
  expect(
    selectPreviewTranslation([entry('zz_ZZ', 'Last'), entry('aa_AA', 'First')], 'it_IT')?.value
  ).toBe('First')
  expect(previewTranslationsForLocale(new Map([['greeting', entries]]), 'de_DE')).toEqual({
    greeting: 'Hallo'
  })
})
