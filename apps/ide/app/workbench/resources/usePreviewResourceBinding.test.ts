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

it('rejects a late viewer after switching between two preview tabs', () => {
  const disposed: string[] = []
  const first = createPreviewResource<string>('first', value => disposed.push(value))
  const second = createPreviewResource<string>('second', value => disposed.push(value))
  const [host, setHost] = createSignal(first)
  const { binding, dispose } = createRoot(dispose => ({
    binding: usePreviewResourceBinding(host),
    dispose
  }))
  try {
    const generation = binding.begin()
    second.attach('current', second.begin())
    setHost(() => second)
    flush()
    expect(binding.attach('late', generation)).toBe(false)
    expect(binding.isCurrent(generation)).toBe(false)
    expect(binding.snapshot()).toBe('current')
    expect(disposed).toEqual(['late'])
  } finally {
    dispose()
    first.dispose()
    second.dispose()
  }
})

it('aborts a superseded preview load and releases its late result once', async () => {
  const disposed: string[] = []
  const preview = createPreviewResource<string>('preview', value => disposed.push(value))
  const late = Promise.withResolvers<string>()
  let signal: AbortSignal | undefined
  try {
    const pending = preview.run((_, request) => {
      signal = request
      return late.promise
    })
    flush()
    const replacement = preview.run(async () => 'current')
    expect(signal?.aborted).toBe(true)
    expect(await pending).toBe(false)
    late.resolve('late')
    expect(await replacement).toBe(true)
    expect(preview.snapshot().value).toBe('current')
    expect(disposed).toEqual(['late'])
  } finally {
    preview.dispose()
  }
})

it('releases the viewer even if aborting a load starts another generation during disposal', async () => {
  const disposed: string[] = []
  const preview = createPreviewResource<string>('preview', value => disposed.push(value))
  preview.attach('viewer', preview.begin())
  const pending = preview.run(async (_, signal) => {
    signal.addEventListener('abort', preview.begin)
    return 'late'
  })
  preview.dispose()
  expect(await pending).toBe(false)
  expect(preview.snapshot()).toMatchObject({ value: null, loading: false })
  expect(disposed).toEqual(['viewer', 'late'])
})
