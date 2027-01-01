import { expect, it } from 'vite-plus/test'
import { decodeFileText } from './fileText'

it('keeps the byte order mark, so that saving the text gives the same bytes', () => {
  const bytes = new TextEncoder().encode('\uFEFFname=Café\r\n')
  const text = decodeFileText('en_US.lang', bytes)
  expect(text).toBe('\uFEFFname=Café\r\n')
  expect(new TextEncoder().encode(text)).toEqual(bytes)
})

it('refuses bytes that are not UTF-8', () => {
  const latin1 = new Uint8Array([0x43, 0x61, 0x66, 0xe9])
  expect(() => decodeFileText('de_DE.lang', latin1)).toThrow('`de_DE.lang` is not valid UTF-8')
  expect(decodeFileText('a.txt', new Uint8Array([0x61]))).toBe('a')
})
