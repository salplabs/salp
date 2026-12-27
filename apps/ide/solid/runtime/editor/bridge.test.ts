import { trackLifetimes } from '../../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import type { EditorCodeState, EditorGroupElements } from '../../editor/contracts'
import { useWorkbenchEditorWorkspace } from './bridge'

const newLifetime = trackLifetimes()
function fixture() {
  const owner = newLifetime()
  return owner.run(() => {
    const bridge = useWorkbenchEditorWorkspace()
    const binding = bridge.registerGroup('group', {} as Parameters<typeof bridge.registerGroup>[1])
    return { owner, binding, services: bridge.services.group('group')! }
  })
}

it('releases a cancelled bind and preserves a newer queued element binding', async () => {
  const { binding, services } = fixture()
  const first = {} as EditorGroupElements,
    second = {} as EditorGroupElements
  const cancelled = services.bind(first)
  cancelled()
  await whenSettled()
  expect(binding.elements[0]()).toBeNull()

  const releaseFirst = services.bind(first)
  await whenSettled()
  const releaseSecond = services.bind(second)
  releaseFirst()
  await whenSettled()
  expect(binding.elements[0]()).toBe(second)
  releaseSecond()
  await whenSettled()
  expect(binding.elements[0]()).toBeNull()
})

it('publishes authoritative code state to synchronous subscribers and retires its capabilities', async () => {
  const { owner, binding, services } = fixture()
  const first: EditorCodeState = { panels: null, error: 'first' }
  const second: EditorCodeState = { panels: null, error: 'second' }
  const seen: EditorCodeState[] = []
  services.subscribeCode(() => {
    seen.push(services.getCodeState())
  })
  const releaseCode = binding.registerCode(() => [], vi.fn())
  binding.publishCode(first)
  binding.publishCode(second)
  expect(services.getCodeState()).toBe(second)
  expect(seen).toEqual([first, second])
  await whenSettled()
  expect(binding.code[0]()).toBe(second)

  releaseCode()
  expect(services.getCodeState()).toEqual({ panels: null, error: null })
  owner.dispose()
  const afterRetirement = vi.fn()
  services.subscribeCode(afterRetirement)
  binding.publishCode(first)
  releaseCode()
  expect(services.getCodeState()).toEqual({ panels: null, error: null })
  expect(afterRetirement).not.toHaveBeenCalled()
})
