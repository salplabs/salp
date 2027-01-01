import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it, vi } from 'vitest'
import { SourceText } from '../editor/sourceText'
import { DiskState } from './diskState'

const draft = (text: string) => new SourceText(new EditorDocument(text).text, '\n')

it('compares the same revision only once until a write changes the baseline', () => {
  const disk = new DiskState('first')
  const source = draft('first')
  const join = vi.spyOn(source, 'toString')
  expect(disk.matchesDisk(source)).toBe(true)
  disk.observe('first')
  expect(disk.matchesDisk(source)).toBe(true)
  expect(join).toHaveBeenCalledOnce()
  disk.observe('second')
  expect(disk.matchesDisk(source)).toBe(false)
  expect(disk.matchesDisk(draft('second'))).toBe(true)
})

it('keeps a decision on the same conflict until the external file matches', () => {
  const disk = new DiskState('base')
  const mine = draft('mine')
  const dirty = () => true
  expect(disk.external('outside', mine, dirty)).toBe('conflict')
  const first = disk.conflict
  expect(disk.external('updated', mine, dirty)).toBe('conflict')
  expect(disk.conflict).toBe(first)
  expect(first?.external).toBe('updated')
  expect(disk.external('mine', mine, dirty)).toBe('ignored')
  expect(disk.conflict).toBeNull()
  expect(disk.detectConflict('later', mine, dirty)).toBe(true)
  expect(disk.conflict).not.toBe(first)
  disk.keepDraft()
  expect(disk.baseline).toBe('later')
  expect(disk.matchesDisk(mine)).toBe(false)
})

it.each([
  [null, null, false],
  [null, undefined, true],
  [undefined, undefined, true],
  [undefined, null, true],
  ['base', null, true],
  ['base', 'base', false],
  ['base', 'changed', true]
] as const)('recovers a draft based on %j with %j on disk', (baseline, current, conflict) => {
  const disk = new DiskState(null, baseline === null)
  disk.recover(baseline, current)
  expect(disk.baseline).toBe(baseline)
  expect(disk.conflict).toEqual(conflict ? { external: current ?? null } : null)
})
