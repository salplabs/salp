import { restoreModelView } from '../modelViewSettings'
import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import type { GeometryDocument, ModelClipboardPayload } from '@salplabs/editor-model'
import { createLifetime } from '~/shared/owner'
import { makeBone } from '../../../../../test/modelBone'
import { createGeometryCommands } from '../geometryCommands'
import { useModelSelectionState } from '../useModelSelectionState'
import { createOutliner } from './outliner'

/** The tree of a model with two cubes, while the timeline is open. */
function setup() {
  const cubes = [0, 1].map(x => ({ origin: [x, 0, 0], size: [1, 1, 1], uv: [0, 0] }))
  const bone = makeBone('root', { cubes: cubes as never })
  const source: GeometryDocument = {
    formatVersion: '1.12.0',
    extras: {},
    legacy: false,
    geometries: [{ description: { identifier: 'geometry.test' }, bones: [bone] }]
  }
  const scope = createLifetime()
  const tree = scope.run(() => {
    const [document, setDocument] = createSignal<GeometryDocument | null>(source, { equals: false })
    const [modelClipboard, setModelClipboard] = createSignal<ModelClipboardPayload | null>(null)
    const selection = useModelSelectionState({
      document,
      restored: restoreModelView({}),
      sidePanel: () => 'animate',
      isElementLocked: () => false,
      emitState: vi.fn(),
      getPreview: () => null,
      persistModelViewState: vi.fn()
    })
    const geometry = createGeometryCommands({
      ...selection,
      isElementLocked: () => false,
      mutate: (edit: () => void) => {
        edit()
        setDocument(value => value)
      },
      modelClipboard,
      setModelClipboard,
      setAnimateStatus: vi.fn(),
      emitState: vi.fn()
    })
    const model = createOutliner({
      state: { selection, document, modelClipboard, previewRef: () => null },
      session: { seedGroupedGeometries: () => [], selectedSeedGeometryId: () => null },
      locks: {},
      dragAndDrop: { outlinerDropHint: () => null },
      elements: {},
      geometry
    } as never)
    return { selectCube: () => selection.selectCube(bone, 0), modelClipboard, model }
  })!
  return { ...tree, bone, [Symbol.dispose]: () => scope.dispose() }
}

it.each(['cut', 'deleteSelection'] as const)(
  'changes the model and no keyframe while the timeline is open: %s',
  async command => {
    using tree = setup()
    tree.selectCube()
    await Promise.resolve()
    tree.model().actions[command]()
    expect(tree.bone.cubes.map(cube => cube.origin?.[0])).toEqual([1])
    await Promise.resolve()
    expect(tree.modelClipboard()?.cubes.length ?? 0).toBe(command === 'cut' ? 1 : 0)
  }
)
