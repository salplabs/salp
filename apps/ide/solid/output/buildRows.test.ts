import { describe, expect, it } from 'vitest'
import type { BuildState } from '../../app/composables/useBuildSession'
import { buildRows } from './buildRows'

const state = (published: unknown[]) =>
  ({
    phase: 'success',
    diagnostics: [],
    overwrite: null,
    stats: { warnings: [], published }
  }) as unknown as BuildState

describe('buildRows', () => {
  const minecraft = {
    id: 'minecraft',
    root: '/games/com.mojang',
    filesWritten: 3,
    filesRemoved: 1,
    written: ['development_behavior_packs/BP/a.json', 'development_behavior_packs/BP/b.json'],
    removed: ['development_behavior_packs/BP/old.json']
  }

  it('lists what a build changed per destination, collapsed until opened', () => {
    expect(buildRows(state([minecraft]), new Set())).toEqual([
      expect.objectContaining({ label: 'Changed in Minecraft', count: 4, collapsed: true })
    ])
    expect(buildRows(state([{ ...minecraft, id: 'server' }]), new Set())[0]!.label).toBe(
      'Changed in Dedicated Server'
    )
    const rows = buildRows(state([minecraft]), new Set(['changed:minecraft']))
    expect(rows.slice(1).map(row => [row.label, row.change])).toEqual([
      ['development_behavior_packs/BP/a.json', 'written'],
      ['development_behavior_packs/BP/b.json', 'written'],
      ['development_behavior_packs/BP/old.json', 'removed'],
      ['1 more', undefined]
    ])
  })

  it('names each project output folder in its changed-files group', () => {
    const root = 'out @home'
    const rows = buildRows(state([{ ...minecraft, root, id: `project:${root}` }]), new Set())
    expect(rows[0]!.label).toBe('Changed in out @home')
  })

  it('names the actual output folder when Preview is unavailable', () => {
    const target = {
      ...minecraft,
      id: 'minecraftPreview',
      fallback: true,
      root: '/project/target/packs'
    }
    expect(buildRows(state([target]), new Set())[0]!.label).toBe('Changed in /project/target/packs')
  })

  it('leaves out destinations the build did not change', () => {
    expect(
      buildRows(state([{ ...minecraft, filesWritten: 0, filesRemoved: 0 }]), new Set())
    ).toEqual([])
  })
})
