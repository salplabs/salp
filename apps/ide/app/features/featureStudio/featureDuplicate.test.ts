import { createSignal, flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createFeatureDuplicate } from './featureDuplicate'
import { trackLifetimes } from '../../../test/lifetimes'

const createLifetime = trackLifetimes()

function fixture(
  duplicate = vi.fn(async () => ({
    primaryPath: 'packs/BP/entities/pig_2.json',
    identifier: 'demo:pig_2',
    displayName: 'Pig',
    files: ['packs/BP/entities/pig_2.json']
  }))
) {
  const [project, setProject] = createSignal<OpenedProject | null>({ id: 'a' } as OpenedProject)
  const inspect = vi.fn(async (base: { kind: string; path: string }) => ({
    base: { ...base, source: 'project', identifier: 'demo:pig' },
    named: true,
    suggested: { identifier: 'demo:pig_2', name: 'Pig' }
  }))
  const openFile = vi.fn()
  const toast = { add: vi.fn() }
  const state = createLifetime().run(() =>
    createFeatureDuplicate({
      project,
      capture: () => {
        const captured = project()
        return {
          project: captured,
          isCurrent: () => project() === captured,
          assertCurrent() {},
          run: (work: () => unknown) => work()
        } as never
      },
      openFile,
      toast,
      created: vi.fn(),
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
      duplicate: duplicate as never
    })
  )
  return { setProject, inspect, openFile, toast, duplicate, state }
}
const input = { identifier: 'demo:pig_2', name: 'Pig', copyLinkedFiles: true }

describe('createFeatureDuplicate', () => {
  it('offers duplication for file types whose definition has a duplicate rule', () => {
    const { state } = fixture()
    expect(state.labelOf('packs/BP/entities/pig.json')).toBe('Entity')
    expect(state.labelOf('packs/BP/blocks/ore.json')).toBe('Block')
    expect(state.labelOf('packs/BP/recipes/pig.json')).toBeNull()
    expect(state.labelOf('notes.txt')).toBeNull()
  })

  it('reads the base identifier, then closes after a successful copy', async () => {
    const { state, duplicate, openFile, toast } = fixture()
    await state.show('packs/BP/entities/pig.json')
    flush()
    expect(state.request()).toMatchObject({ path: 'packs/BP/entities/pig.json', label: 'Entity' })
    expect(state.original()).toMatchObject({
      base: { identifier: 'demo:pig' },
      suggested: { identifier: 'demo:pig_2', name: 'Pig' },
      named: true
    })
    await state.create(input)
    flush()
    expect(duplicate).toHaveBeenCalledWith('entity', 'packs/BP/entities/pig.json', input)
    expect(state.isOpen()).toBe(false)
    expect(openFile).toHaveBeenCalledWith('packs/BP/entities/pig_2.json')
    expect(toast.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Feature created', color: 'success' })
    )
  })

  it('keeps the dialog open with the error when the copy fails', async () => {
    const { state } = fixture(
      vi.fn(async () => {
        throw new Error('Already in the project: packs/BP/entities/pig_copy.json')
      })
    )
    await state.show('packs/BP/entities/pig.json')
    await state.create(input)
    flush()
    expect(state.isOpen()).toBe(true)
    expect(state.busy()).toBe(false)
    expect(state.error()).toBe('Already in the project: packs/BP/entities/pig_copy.json')
  })

  it('closes when the user opens another project', async () => {
    const { state, duplicate, setProject } = fixture()
    await state.show('packs/BP/entities/pig.json')
    setProject({ id: 'b' } as OpenedProject)
    flush()
    expect(state.isOpen()).toBe(false)
    await state.create(input)
    expect(duplicate).not.toHaveBeenCalled()
  })

  it('ignores what it learns about a file after the dialog shows another one', async () => {
    const { state, inspect } = fixture()
    const late = Promise.withResolvers<never>()
    inspect.mockReturnValueOnce(late.promise)
    const first = state.show('packs/BP/entities/cow.json')
    await state.show('packs/BP/entities/pig.json')
    late.reject(new Error('Could not read cow.json'))
    await first
    flush()
    expect(state.error()).toBeNull()
    expect(state.original()).toMatchObject({ base: { path: 'packs/BP/entities/pig.json' } })
  })
})
