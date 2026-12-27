import { describe, expect, it } from 'vite-plus/test'
import { cloneJson } from './cloneJson'

describe('cloneJson', () => {
  it('deeply copies plain JSON values', () => {
    const value = { a: [1, { b: 'c' }], d: null }
    const clone = cloneJson(value)
    expect(clone).toStrictEqual(value)
    clone.a.push(2)
    expect(value.a).toHaveLength(2)
    expect(cloneJson(3)).toBe(3)
  })

  it('delegates to a value that clones itself', () => {
    const replica = { replica: true }
    const view = { [Symbol.for('salp.cloneJson')]: () => replica }
    expect(cloneJson({ nested: view }).nested).toBe(replica)
  })
})
