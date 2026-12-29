import { describe, expect, it } from 'vite-plus/test'
import {
  bonesUnderLocks,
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
    const bones = [...parents].map(([name, parent]) => ({ name, parent }))
    expect([...bonesUnderLocks(bones, { root: true })]).toEqual(['arm', 'hand'])
    expect([...bonesUnderLocks(bones, { arm: true })]).toEqual(['hand'])
    expect(bonesUnderLocks(bones, {}).size).toBe(0)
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
