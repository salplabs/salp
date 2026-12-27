import { describe, expect, it } from 'vitest'
import { tabCommandTargets } from './tabCommands'

const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
const ids = (tabs: readonly { id: string }[] | null) => tabs?.map(tab => tab.id) ?? null

describe('tabCommandTargets', () => {
  it('closes the active tab, the others or every tab', () => {
    expect(ids(tabCommandTargets('close', [a, b, c], b))).toEqual(['b'])
    expect(ids(tabCommandTargets('closeOthers', [a, b, c], b))).toEqual(['a', 'c'])
    expect(ids(tabCommandTargets('closeAll', [a, b, c], b))).toEqual(['a', 'b', 'c'])
  })

  it('has nothing to do without tabs, an active tab or other tabs', () => {
    expect(tabCommandTargets('close', [], null)).toBeNull()
    expect(tabCommandTargets('closeAll', [], null)).toBeNull()
    expect(tabCommandTargets('closeOthers', [a], a)).toBeNull()
    expect(tabCommandTargets('closeOthers', [a, b], null)).toBeNull()
    expect(tabCommandTargets('next', [a], a)).toBeNull()
  })

  it('cycles through the strip and wraps at both ends', () => {
    expect(ids(tabCommandTargets('next', [a, b, c], a))).toEqual(['b'])
    expect(ids(tabCommandTargets('next', [a, b, c], c))).toEqual(['a'])
    expect(ids(tabCommandTargets('previous', [a, b, c], a))).toEqual(['c'])
    expect(ids(tabCommandTargets('previous', [a, b, c], b))).toEqual(['a'])
  })

  it('starts from the edge when the active tab is not on the strip', () => {
    const hidden = { id: 'hidden' }
    expect(ids(tabCommandTargets('next', [a, b], hidden))).toEqual(['a'])
    expect(ids(tabCommandTargets('previous', [a, b], hidden))).toEqual(['b'])
  })
})
