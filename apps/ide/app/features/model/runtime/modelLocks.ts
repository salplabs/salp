import { createMemo, type Accessor, type Signal } from '@solidjs/signals'
import { type EditableBone, bonesUnderLocks, toggleLockState } from '@salpland/editor-model'

type Context = {
  bones: Accessor<EditableBone[]>
  lockedElements: Signal<Record<string, boolean>>
  mutateMetadata: (action: () => void, label: string) => void
  persistModelViewState: () => void
  emitState: () => void
}
export function createModelLocks(bindings: Context) {
  function elementLockKey(bone: string, cube: number | null = null, locator: string | null = null) {
    if (locator) return `${bone}#locator.${locator}`
    if (cube !== null) return `${bone}#cube.${cube}`
    return bone
  }

  /** Usually empty, and every row and lane asks it. */
  const lockedByAncestor = createMemo(() =>
    bonesUnderLocks(bindings.bones(), bindings.lockedElements[0]())
  )

  function isElementLocked(
    bone: string,
    cube: number | null = null,
    locator: string | null = null
  ) {
    const lockedElementsValue1 = bindings.lockedElements[0]()
    return (
      lockedByAncestor().has(bone) ||
      lockedElementsValue1[elementLockKey(bone)] === true ||
      lockedElementsValue1[elementLockKey(bone, cube, locator)] === true
    )
  }

  function toggleElementLock(
    bone: string,
    cube: number | null = null,
    locator: string | null = null
  ) {
    // An inherited lock can only be released from the ancestor that owns it;
    // adding a child lock here would make the control appear to change while
    // leaving the subtree locked.
    if (lockedByAncestor().has(bone)) return
    bindings.mutateMetadata(() => {
      const key = elementLockKey(bone, cube, locator)
      bindings.lockedElements[1](current => toggleLockState(current, key))
    }, 'Toggle lock')
    bindings.persistModelViewState()
    bindings.emitState()
  }

  return { isElementLocked, toggleElementLock }
}
