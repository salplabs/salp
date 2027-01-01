import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { ModelOutlinerTreeModel, OutlinerElementRef } from '@salplabs/editor-model'
import { ModelOutliner } from './ModelOutliner'
import type { ModelController } from './useModelRuntime'

/** The tree hands focus to a row a microtask after it's focused; keys go to that row. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}

function fixture(
  cubes: boolean,
  actions: Record<string, unknown> = {},
  locator: string | null = null
) {
  const [selection, setSelection] = createSignal<OutlinerElementRef[]>([])
  const changed = vi.fn((refs: OutlinerElementRef[], _primary: OutlinerElementRef | null) =>
    setSelection(refs)
  )
  const model = (): ModelOutlinerTreeModel =>
    ({
      seedGroupedGeometries: [],
      document: { geometries: [] },
      bones: cubes
        ? [
            {
              name: 'root',
              cubes: [{}, {}],
              locators: locator === null ? undefined : { [locator]: { offset: [0, 0, 0] } }
            }
          ]
        : [
            { name: 'first', cubes: [] },
            { name: 'second', cubes: [] }
          ],
      expandedBones: { root: true },
      selectedBoneName: locator === null ? null : 'root',
      selectedBoneGroup:
        locator !== null
          ? ['root']
          : selection()
              .filter(ref => ref.kind === 'bone')
              .map(ref => ref.bone),
      selectedCubes: selection().filter(ref => ref.kind === 'cube'),
      selectedLocatorName: locator,
      actions: {
        setSelection: changed,
        isElementLocked: () => false,
        isBoneVisible: () => true,
        ...actions
      }
    }) as unknown as ModelOutlinerTreeModel
  const [, setOutlinerTreeRef] = createSignal(null)
  const api = {
    outlinerModel: model,
    setOutlinerTreeRef
  } as unknown as ModelController
  const view = render(() => <ModelOutliner api={api} />)
  flush()
  const row = (key: string) => view.container.querySelector(`[data-tree-key="${key}"]`)!
  return { ...view, changed, row }
}

it.each(['', 'tip'])('marks the dropped locator "%s" instead of its parent', async locator => {
  const view = fixture(true, {}, locator)
  await settled()
  expect(view.row(`locator:root:${locator}`).getAttribute('aria-selected')).toBe('true')
  expect(view.row('bone:root').getAttribute('aria-selected')).not.toBe('true')
})

it.each([false, true])(
  'uses the clicked primary selection instead of the first visible row (cubes=%s)',
  cubes => {
    const view = fixture(cubes)
    const keys = cubes ? ['cube:root:0', 'cube:root:1'] : ['bone:first', 'bone:second']
    const refs: OutlinerElementRef[] = cubes
      ? [
          { kind: 'cube', bone: 'root', index: 0 },
          { kind: 'cube', bone: 'root', index: 1 }
        ]
      : [
          { kind: 'bone', bone: 'first' },
          { kind: 'bone', bone: 'second' }
        ]
    fireEvent.mouseDown(view.row(keys[0]!))
    flush()
    fireEvent.mouseDown(view.row(keys[1]!), { ctrlKey: true })
    flush()
    expect(view.changed).toHaveBeenLastCalledWith(refs, refs[1])
    fireEvent.mouseDown(view.row(keys[1]!), { ctrlKey: true })
    flush()
    expect(view.changed).toHaveBeenLastCalledWith([refs[0]], null)
  }
)

it('uses the target of keyboard range selection as primary even before the focus callback runs', async () => {
  const view = fixture(false)
  const tree = view.getByRole('tree', { name: 'Model outliner' })
  await settled()
  tree.focus()
  await settled()
  fireEvent.keyDown(document.activeElement!, { key: 'Home' })
  await settled()
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', shiftKey: true })
  await settled()
  expect(view.changed).toHaveBeenLastCalledWith(
    [
      { kind: 'bone', bone: 'first' },
      { kind: 'bone', bone: 'second' }
    ],
    { kind: 'bone', bone: 'second' }
  )
})

it('drags a row onto another through pointer events and ends the drag once', async () => {
  const order: string[] = []
  const actions = {
    startOutlinerDrag: vi.fn(() => true),
    onBoneDragOver: vi.fn(),
    onBoneDrop: vi.fn(() => order.push('drop')),
    onOutlinerDragEnd: vi.fn(() => order.push('end')),
    clearOutlinerDropHint: vi.fn()
  }
  const view = fixture(false, actions)
  await settled()
  const source = view.container.querySelector<HTMLElement>('[data-outliner-key="bone:first"]')!
  const second = view.container.querySelector<HTMLElement>('[data-outliner-key="bone:second"]')!
  const at = { clientX: 5, clientY: 5, pointerId: 1, button: 0, buttons: 1, isPrimary: true }
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const fromPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(second)
  try {
    fireEvent.pointerDown(source, at)
    fireEvent.pointerMove(document, { ...at, clientY: 30 })
    await frame()
    await frame()
    fireEvent.pointerUp(document, { ...at, clientY: 30, buttons: 0 })
    await frame()
  } finally {
    fromPoint.mockRestore()
  }
  expect(actions.startOutlinerDrag).toHaveBeenCalledWith({ kind: 'bone', name: 'first' })
  expect(actions.onBoneDragOver).toHaveBeenCalledWith(
    { clientX: 5, clientY: 30, el: second },
    1,
    'second'
  )
  expect(actions.onBoneDrop).toHaveBeenCalledWith(
    { clientX: 5, clientY: 30, el: second },
    1,
    'second'
  )
  expect(order).toEqual(['drop', 'end'])
})
