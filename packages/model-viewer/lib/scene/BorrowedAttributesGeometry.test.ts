import { BufferAttribute } from '@salplabs/scene'
import { expect, it } from 'vite-plus/test'
import { BorrowedAttributesGeometry } from './BorrowedAttributesGeometry'

it('disposes only owned GPU resources and retains live borrowed CPU attributes', () => {
  const position = new BufferAttribute(new Float32Array(12), 3)
  const skin = new BufferAttribute(new Uint16Array(16), 4)
  const owned = new BufferAttribute(new Float32Array(12), 3)
  const index = new BufferAttribute(new Uint32Array([0, 1]), 1)
  const geometry = new BorrowedAttributesGeometry({ position, skinIndex: skin })
  geometry.setAttribute('color', owned)
  geometry.setIndex(index)
  geometry.addEventListener('dispose', () => {
    expect(geometry.getAttribute('position')).toBeUndefined()
    expect(geometry.getAttribute('skinIndex')).toBeUndefined()
    expect(geometry.getAttribute('color')).toBe(owned)
    expect(geometry.index).toBe(index)
  })
  geometry.dispose()
  expect(geometry.getAttribute('position')).toBe(position)
  expect(geometry.getAttribute('skinIndex')).toBe(skin)
  position.array[0] = 42
  expect(geometry.getAttribute('position').getX(0)).toBe(42)
})

it('restores borrowed views after a failing disposal observer and preserves accepted replacements', () => {
  const position = new BufferAttribute(new Float32Array(12), 3)
  const replacement = new BufferAttribute(new Float32Array(12), 3)
  const geometry = new BorrowedAttributesGeometry({ position })
  const failure = () => {
    throw new Error('observer failure')
  }
  geometry.addEventListener('dispose', failure)
  expect(() => geometry.dispose()).toThrow('observer failure')
  expect(geometry.getAttribute('position')).toBe(position)
  geometry.removeEventListener('dispose', failure)
  geometry.addEventListener('dispose', () => geometry.setAttribute('position', replacement))
  geometry.dispose()
  expect(geometry.getAttribute('position')).toBe(replacement)
})

it('treats cloned and explicitly replaced attributes as owned resources', () => {
  const position = new BufferAttribute(new Float32Array(12), 3)
  const geometry = new BorrowedAttributesGeometry({ position })
  const clone = geometry.clone()
  expect(clone.getAttribute('position')).not.toBe(position)
  clone.addEventListener('dispose', () => expect(clone.getAttribute('position')).toBeDefined())
  clone.dispose()
  const owned = new BufferAttribute(new Float32Array(12), 3)
  geometry.setAttribute('position', owned)
  geometry.addEventListener('dispose', () => expect(geometry.getAttribute('position')).toBe(owned))
  geometry.dispose()
})
