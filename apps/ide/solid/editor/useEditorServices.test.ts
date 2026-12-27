import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { useEditorServices } from './useEditorServices'

it('resolves a lazy service getter that constructs a memo before vendor effect callbacks snapshot it', () => {
  const run = vi.fn()
  const warnings = vi.spyOn(console, 'warn')
  let dispose!: () => void
  let update!: (value: number) => number
  createRoot(stop => {
    dispose = stop
    const [revision, setRevision] = createSignal(0)
    update = setRevision
    // JSX props may defer memo construction until their getter is first read.
    const props = {
      get services() {
        return createMemo(() => ({ revision: revision(), run }))()
      }
    }
    const services = useEditorServices(() => props.services)
    createEffect(
      () => revision(),
      () => services.current().run(services.current().revision)
    )
  })
  try {
    flush()
    update(1)
    flush()
    expect(run.mock.calls).toEqual([[0], [1]])
    expect(warnings.mock.calls.flat().join(' ')).not.toMatch(
      /PRIMITIVE_IN_EFFECT_CALLBACK|PRIMITIVE_IN_FORBIDDEN_SCOPE|STRICT_READ_UNTRACKED|NO_OWNER/
    )
  } finally {
    dispose()
    warnings.mockRestore()
  }
})
