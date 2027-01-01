import { createRoot, createSignal, flush } from '@solidjs/signals'
import { expect, it } from 'vite-plus/test'
import { createPreviewResource } from './previewResource'
import { usePreviewResourceBinding } from './usePreviewResourceBinding'

it('finishes on its last resource when the host moves to a tab without one', () => {
  const first = createPreviewResource<string>('first', () => {})
  const second = createPreviewResource<string>('second', () => {})
  const [host, setHost] = createSignal<typeof first | undefined>(first)
  const { binding, dispose } = createRoot(dispose => ({
    binding: usePreviewResourceBinding(host),
    dispose
  }))
  const generation = binding.begin()
  binding.attach('runtime', generation)
  flush()
  expect(binding.snapshot()).toBe('runtime')

  // A text tab: the closing pane still saves its state and stops its loops.
  setHost(undefined)
  flush()
  expect(binding.snapshot()).toBe('runtime')
  expect(binding.isCurrent(generation)).toBe(true)
  first.dispose()
  expect(binding.isCurrent(generation)).toBe(false)

  // A replaced resource is still followed.
  setHost(() => second)
  flush()
  expect(binding.resource()).toBe(second)
  dispose()
  second.dispose()
})
