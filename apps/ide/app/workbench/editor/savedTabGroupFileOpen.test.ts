import { describe, expect, it } from 'vitest'
import { savedTabGroupForFile } from './savedTabGroupFileOpen'
import type { SavedTabGroup } from '~/workbench/tabs/savedTabGroups'

function bookmark(id: string, updatedAt: number, path = 'BP/scripts/a.ts'): SavedTabGroup {
  return {
    id,
    name: id,
    label: id,
    featureKey: null,
    expanded: false,
    members: [{ memberPath: path, descriptor: { kind: 'file', path, sourceDocument: true } }],
    activeMember: 0,
    recentMembers: [0],
    createdAt: 1,
    updatedAt
  }
}

describe('saved group file matching', () => {
  it('matches canonical member paths while preserving case-distinct files and ignoring secondary descriptor paths', () => {
    const match = bookmark('match', 1)
    const secondary = bookmark('secondary', 10, 'BP/scripts/other.ts')
    secondary.members[0]!.descriptor = {
      kind: 'feature-composite-probe',
      path: 'model.json',
      memberSource: 'BP/scripts/a.ts'
    }
    expect(savedTabGroupForFile([secondary, match], './BP\\scripts\\a.ts')).toBe(match)
    expect(savedTabGroupForFile([match], 'BP/scripts/A.ts')).toBeNull()
    expect(savedTabGroupForFile([secondary], 'BP/scripts/a.ts')).toBeNull()
  })

  it('prefers the focused open matching bookmark before recency, then uses newest metadata and stable IDs', () => {
    const older = bookmark('older', 10)
    const recent = bookmark('recent', 20)
    const tie = bookmark('alphabetical', 20)
    const unrelated = bookmark('unrelated', 100, 'other.ts')
    expect(
      savedTabGroupForFile([older, recent, tie, unrelated], 'BP/scripts/a.ts', [
        'unrelated',
        'older',
        'recent'
      ])
    ).toBe(older)
    expect(savedTabGroupForFile([older, recent, tie], 'BP/scripts/a.ts')).toBe(tie)
    expect(savedTabGroupForFile([tie, older, recent], 'BP/scripts/a.ts')).toBe(tie)
    expect(savedTabGroupForFile([older], 'missing.ts')).toBeNull()
  })
})
