import { createSignal, flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import { useExplorerFeatureDuplicate } from './useExplorerFeatureDuplicate'

function fixture(duplicate = vi.fn(async () => true)) {
  const project = createSignal<OpenedProject | null>({ id: 'a' } as OpenedProject)
  const inspect = vi.fn(async (base: { kind: string; path: string }) => ({
    base: { ...base, source: 'project', identifier: 'demo:pig' },
    named: true,
    suggested: { identifier: 'demo:pig_2', name: 'Pig' }
  }))
  const state = useExplorerFeatureDuplicate({
    currentProject: project[0],
    // The language service's classification; only some kinds can be duplicated.
    fileType: (path: string) =>
      path.startsWith('packs/BP/entities/')
        ? 'entity'
        : path.startsWith('packs/BP/blocks/')
          ? 'block'
          : path.startsWith('packs/BP/recipes/')
            ? 'recipe'
            : null,
    planner: { inspect } as never,
    duplicate
  })
  return { project, inspect, duplicate, state }
}
const input = { identifier: 'demo:pig_2', name: 'Pig', copyLinkedFiles: true }

describe('useExplorerFeatureDuplicate', () => {
  it('offers duplication for file types whose definition has a duplicate rule', () => {
    const { state } = fixture()
    expect(state.labelOf('packs/BP/entities/pig.json')).toBe('Entity')
    expect(state.labelOf('packs/BP/blocks/ore.json')).toBe('Block')
    expect(state.labelOf('packs/BP/recipes/pig.json')).toBeNull()
    expect(state.labelOf('notes.txt')).toBeNull()
  })

  it('reads the base identifier, then closes after a successful copy', async () => {
    const { state, duplicate } = fixture()
    await state.open('packs/BP/entities/pig.json')
    flush()
    expect(state.snapshot()).toMatchObject({
      path: 'packs/BP/entities/pig.json',
      label: 'Entity',
      baseIdentifier: 'demo:pig',
      suggested: { identifier: 'demo:pig_2', name: 'Pig' },
      named: true,
      loading: false
    })
    await state.confirm(input)
    flush()
    expect(duplicate).toHaveBeenCalledWith('entity', 'packs/BP/entities/pig.json', input)
    expect(state.snapshot().path).toBeNull()
  })

  it('keeps the dialog open with the error when the copy fails', async () => {
    const { state } = fixture(
      vi.fn(async () => {
        throw new Error('Already in the project: packs/BP/entities/pig_copy.json')
      })
    )
    await state.open('packs/BP/entities/pig.json')
    await state.confirm(input)
    flush()
    expect(state.snapshot()).toMatchObject({
      path: 'packs/BP/entities/pig.json',
      pending: false,
      error: 'Already in the project: packs/BP/entities/pig_copy.json'
    })
  })

  it('hides a dialog opened for another project', async () => {
    const { state, project } = fixture()
    await state.open('packs/BP/entities/pig.json')
    project[1]({ id: 'b' } as OpenedProject)
    flush()
    expect(state.snapshot().path).toBeNull()
  })
})
