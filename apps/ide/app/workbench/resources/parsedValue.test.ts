import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it, vi } from 'vitest'
import { readTextDocument, SourceText } from '../editor/sourceText'
import { ParsedValue } from './parsedValue'

it('keeps the previous projection for display only, including after a failed read', () => {
  const document = new EditorDocument('1')
  const source = () => new SourceText(document.text, '\n')
  const parsed = new ParsedValue(document, {
    readValue: doc => JSON.parse(doc.text.toString()) as number
  })
  parsed.refresh(source())
  expect(parsed.current?.value).toBe(1)
  document.apply([{ from: 0, to: 1, insert: document.text.create('{') }])
  parsed.invalidate()
  expect(parsed.current).toBeNull()
  expect(parsed.display?.value).toBe(1)
  expect(parsed.forEdit(source())).toBeNull()
  expect(parsed.error).toBeTruthy()
  expect(parsed.display?.value).toBe(1)
  document.apply([{ from: 0, to: 1, insert: document.text.create('2') }])
  parsed.invalidate()
  expect(parsed.error).toBeNull()
  expect(parsed.forEdit(source())).toBe(2)
  expect(parsed.display?.value).toBe(2)
})

it('reads on demand without subscribing a text-only view', () => {
  const document = new EditorDocument('1')
  const source = new SourceText(document.text, '\n')
  const readValue = vi.fn(() => 1)
  const parsed = new ParsedValue(document, { readValue })
  parsed.use(false)
  parsed.refresh(source)
  expect(readValue).not.toHaveBeenCalled()
  expect(parsed.forEdit(source)).toBe(1)
  parsed.invalidate()
  parsed.refresh(source)
  expect(readValue).toHaveBeenCalledOnce()
  expect(parsed.current).toBeNull()
  expect(parsed.use(true)).toBe(true)
  parsed.refresh(source)
  expect(parsed.current?.value).toBe(1)
  parsed.use(false)
  expect(parsed.use(true)).toBe(false)
  expect(parsed.forEdit(source)).toBe(1)
  expect(readValue).toHaveBeenCalledTimes(2)
  parsed.use(false)
  parsed.invalidate()
  expect(parsed.current).toBeNull()
  expect(parsed.use(true)).toBe(true)
})

it('joins plain text only on demand and keeps the line endings of that revision', () => {
  const document = new EditorDocument('a\n')
  const source = new SourceText(document.text, '\r\n')
  const join = vi.spyOn(source, 'toString')
  const parsed = new ParsedValue(document, { readValue: readTextDocument })
  parsed.refresh(source)
  const before = parsed.current
  document.apply([{ from: 0, to: 1, insert: document.text.create('b') }])
  parsed.invalidate()
  parsed.refresh(new SourceText(document.text, '\n'))
  expect(join).not.toHaveBeenCalled()
  expect(before?.value).toBe('a\r\n')
  expect(join).toHaveBeenCalledOnce()
  expect(parsed.current?.value).toBe('b\n')
  expect(parsed.validate('plain text')).toBeNull()
})
