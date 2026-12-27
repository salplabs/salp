import { render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE, onSettled } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { LoadingState, SkeletonRows } from './loading'

describe('shared loading presentation', () => {
  it('announces one task label and keeps placeholder graphics out of the accessibility tree', () => {
    const view = render(() => (
      <LoadingState label="Loading project" description="Checking linked folders." variant="fill">
        <SkeletonRows rows={4} variant="form" />
      </LoadingState>
    ))
    flush()
    expect(view.getAllByRole('status')).toHaveLength(1)
    expect(view.getByRole('status', { name: 'Loading project' }).getAttribute('aria-busy')).toBe(
      'true'
    )
    expect(view.getByText('Checking linked folders.')).toBeTruthy()
    expect(view.container.querySelector('[data-skeleton-rows]')?.getAttribute('aria-hidden')).toBe(
      'true'
    )
    expect(view.container.querySelectorAll('[data-skeleton-row]')).toHaveLength(4)
    expect(view.queryByRole('img')).toBeNull()
  })
  it('retains an owned placeholder while its task label changes and cleans it up once', () => {
    let update!: (label: string) => void
    const mounted = vi.fn(),
      disposed = vi.fn()
    const Slot = () => {
      onSettled(() => {
        mounted()
        return disposed
      })
      return <span>Placeholder</span>
    }
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [label, setLabel] = createSignal('Starting')
      update = setLabel
      return (
        <LoadingState label={label()}>
          <Slot />
        </LoadingState>
      )
    })
    flush()
    const slot = view.getByText('Placeholder')
    update('Restoring editors')
    flush()
    expect(view.getByRole('status', { name: 'Restoring editors' })).toBeTruthy()
    expect(view.getByText('Placeholder')).toBe(slot)
    expect(mounted).toHaveBeenCalledOnce()
    view.unmount()
    expect(disposed).toHaveBeenCalledOnce()
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
    capture.stop()
  })
})
