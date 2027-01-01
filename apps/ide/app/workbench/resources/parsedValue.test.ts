import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it } from 'vitest'
import { ParsedValue } from './parsedValue'

function setup(source: string) {
  const document = new EditorDocument(source)
  const parsed = new ParsedValue(document)
  const replace = (next: string) => {
    document.apply([{ from: 0, to: document.text.length, insert: document.text.create(next) }])
    parsed.invalidate()
  }
  return { parsed, replace }
}

it('keeps the previous projection for display only, including after a failed read', () => {
  const { parsed, replace } = setup('1')
  parsed.attach()
  parsed.refresh()
  expect(parsed.current?.value).toBe(1)
  replace('{')
  expect(parsed.current).toBeNull()
  expect(parsed.display?.value).toBe(1)
  expect(parsed.forEdit()).toBeNull()
  expect(parsed.error).toBeTruthy()
  expect(parsed.display?.value).toBe(1)
  replace('2')
  expect(parsed.error).toBeNull()
  expect(parsed.forEdit()).toBe(2)
  expect(parsed.display?.value).toBe(2)
})

it('reads on demand while no reader is attached', () => {
  const { parsed, replace } = setup('{"a":1}')
  parsed.refresh()
  expect(parsed.current).toBeNull()
  expect(parsed.forEdit()).toEqual({ a: 1 })
  expect(parsed.current).toBeNull()
  replace('{"a":2}')
  parsed.refresh()
  expect(parsed.current).toBeNull()
  parsed.attach()
  expect(parsed.outdated).toBe(true)
  parsed.refresh()
  expect(parsed.current?.value).toEqual({ a: 2 })
})

it('keeps a value for the next reader until the text changes', () => {
  const { parsed, replace } = setup('{"a":1}')
  parsed.attach()
  parsed.refresh()
  const { value } = parsed.current!
  parsed.detach()
  expect(parsed.forEdit()).toBe(value)
  parsed.attach()
  expect(parsed.outdated).toBe(false)
  expect(parsed.current?.value).toBe(value)
  parsed.detach()
  replace('{"a":2}')
  expect(parsed.current).toBeNull()
  parsed.attach()
  expect(parsed.outdated).toBe(true)
})

it('follows the text until its last reader is gone', () => {
  const { parsed, replace } = setup('1')
  parsed.attach()
  parsed.attach()
  parsed.refresh()
  parsed.detach()
  replace('2')
  parsed.refresh()
  expect(parsed.current?.value).toBe(2)
  parsed.detach()
  replace('3')
  parsed.refresh()
  expect(parsed.current).toBeNull()
})
