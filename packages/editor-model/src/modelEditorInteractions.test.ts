import { describe, expect, it } from 'vite-plus/test'
import {
  hasLockedAncestor,
  renameElementLockKeys,
  toggleLockState,
  wouldCreateHierarchyCycle
} from './modelEditorInteractions'

describe('Model Studio interaction state', () => {
  const parents = new Map([
    ['root', undefined],
    ['arm', 'root'],
    ['hand', 'arm']
  ])

  it('enforces inherited locks and lets the owning ancestor release them', () => {
    expect(hasLockedAncestor('hand', parents, new Set(['root']))).toBe(true)
    expect(hasLockedAncestor('root', parents, new Set(['root']))).toBe(false)
    expect(toggleLockState({}, 'root')).toEqual({ root: true })
    expect(toggleLockState({ root: true }, 'root')).toEqual({})
  })

  it('rejects hierarchy cycles', () => {
    expect(wouldCreateHierarchyCycle('root', 'hand', parents)).toBe(true)
    expect(wouldCreateHierarchyCycle('hand', 'root', parents)).toBe(false)
  })

  it('moves element lock keys with a bone rename', () => {
    expect(
      renameElementLockKeys({ arm: true, 'arm#cube.0': true, leg: true }, 'arm', 'arm_new')
    ).toEqual({ arm_new: true, 'arm_new#cube.0': true, leg: true })
  })
})
