import {
  requestTranslationLookup,
  type LanguageServerConnection
} from '@salplabs/ide-runtime/browser'
import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { useFeatureTranslations } from './useFeatureTranslations'

vi.mock('@salplabs/ide-runtime/browser', () => ({ requestTranslationLookup: vi.fn() }))
const lookup = vi.mocked(requestTranslationLookup)
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  lookup.mockReset()
})
const entry = (value: string) => ({
  locale: 'en_US',
  value,
  uri: 'file:///texts/en_US.lang',
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: value.length } }
})

function fixture() {
  return createRoot(release => {
    dispose = release
    const [key, setKey] = createSignal('first')
    const connection = {} as LanguageServerConnection
    const [locale, setLocale] = createSignal('en_US')
    const result = useFeatureTranslations({
      values: () => ({ rawtext: [{ translate: key() }] }),
      connection: () => connection,
      uri: () => 'file:///BP/dialogue/test.json',
      locale
    })
    return { setKey, setLocale, read: () => result.translations() }
  })
}
async function settle() {
  for (let count = 0; count < 6; count++) {
    flush()
    await Promise.resolve()
  }
  flush()
}

it('retries a failed lookup after navigating away and back, then caches the successful reply', async () => {
  lookup.mockRejectedValueOnce(new Error('Connection temporarily unavailable'))
  lookup.mockImplementation(async (_connection, request) => ({
    key: request.key,
    entries: [entry(request.key)]
  }))
  const test = fixture()
  test.read()
  await settle()
  expect(test.read()).toEqual({})
  test.setKey('second')
  await settle()
  expect(test.read()).toEqual({ second: 'second' })
  test.setKey('first')
  await settle()
  expect(test.read()).toEqual({ first: 'first' })
  expect(lookup.mock.calls.map(([, request]) => request.key)).toEqual(['first', 'second', 'first'])
  test.setKey('second')
  await settle()
  test.setKey('first')
  await settle()
  expect(test.read()).toEqual({ first: 'first' })
  expect(lookup).toHaveBeenCalledTimes(3)
})

it('caches successful empty replies', async () => {
  lookup.mockImplementation(async (_connection, request) => ({ key: request.key, entries: [] }))
  const test = fixture()
  test.read()
  await settle()
  test.setKey('second')
  await settle()
  test.setKey('first')
  await settle()
  expect(test.read()).toEqual({})
  expect(lookup.mock.calls.map(([, request]) => request.key)).toEqual(['first', 'second'])
})

it('changes locale without requesting the same key again', async () => {
  lookup.mockImplementation(async (_connection, request) => ({
    key: request.key,
    entries: [entry('Hello'), { ...entry('Hallo'), locale: 'de_DE' }]
  }))
  const test = fixture()
  test.read()
  await settle()
  expect(test.read()).toEqual({ first: 'Hello' })
  test.setLocale('de_DE')
  await settle()
  expect(test.read()).toEqual({ first: 'Hallo' })
  expect(lookup).toHaveBeenCalledTimes(1)
})
