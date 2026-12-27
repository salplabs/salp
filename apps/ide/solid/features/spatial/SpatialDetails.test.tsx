import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { StructureResource } from '../../../app/features/structure/structureResource'
import type { SpatialRuntime } from './useSpatialRuntime'
import { SpatialDetails } from './SpatialDetails'

afterEach(cleanup)
function fixture() {
  let publish!: (size: { x: number; y: number; z: number }) => void
  let invalidate!: () => void
  let complete!: () => void
  let fail!: (error: Error) => void
  const resize = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        complete = resolve
        fail = reject
      })
  )
  const view = render(() => {
    const [size, setSize] = createSignal({ x: 2, y: 3, z: 4 })
    const [revision, setRevision] = createSignal(0)
    publish = setSize
    invalidate = () => setRevision(value => value + 1)
    const resource = {
      value: {
        get value() {
          return { preview: { size: size(), palette: [], entities: [] } }
        }
      },
      resize
    } as unknown as StructureResource
    const runtime = {
      kind: 'structure',
      isJigsaw: false,
      studio: { editable: () => true },
      resource: () => {
        revision()
        return resource
      }
    } as unknown as SpatialRuntime
    return <SpatialDetails runtime={runtime} />
  })
  const input = view.getByRole('spinbutton', {
    name: 'Width / Height / Depth X'
  }) as HTMLInputElement
  return {
    view,
    input,
    resize,
    publish: (size: { x: number; y: number; z: number }) => publish(size),
    invalidate: () => invalidate(),
    complete: () => complete(),
    fail: (error: Error) => fail(error)
  }
}
it('preserves dimension drafts through unrelated canonical updates and resyncs changed dimensions without replacing fields', () => {
  const capture = OBSERVE!.diagnostics.capture()
  try {
    const f = fixture()
    fireEvent.input(f.input, { target: { value: '7' } })
    fireEvent.keyDown(f.input, { key: 'Enter' })
    flush()
    f.invalidate()
    flush()
    expect(f.input.value).toBe('7')
    f.publish({ x: 5, y: 6, z: 7 })
    flush()
    expect(f.input.value).toBe('5')
    expect(f.view.getByRole('spinbutton', { name: 'Width / Height / Depth X' })).toBe(f.input)
    expect(
      capture.events.filter(event => /STRICT_READ|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code))
    ).toEqual([])
  } finally {
    capture.stop()
  }
})
it('retains the submitted draft while resizing and resyncs the final canonical size after completion', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  try {
    const f = fixture()
    fireEvent.input(f.input, { target: { value: '7' } })
    fireEvent.keyDown(f.input, { key: 'Enter' })
    flush()
    fireEvent.click(f.view.getByRole('button', { name: 'Apply size' }))
    flush()
    expect(f.resize).toHaveBeenCalledExactlyOnceWith({ x: 7, y: 3, z: 4 })
    expect(f.input.disabled).toBe(true)
    f.publish({ x: 3, y: 3, z: 4 })
    flush()
    f.publish({ x: 6, y: 3, z: 4 })
    flush()
    expect(f.input.value).toBe('7')
    f.complete()
    await waitFor(() => {
      flush()
      expect(f.input.disabled).toBe(false)
      expect(f.input.value).toBe('6')
    })
    expect(
      capture.events.filter(event => /STRICT_READ|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code))
    ).toEqual([])
  } finally {
    capture.stop()
  }
})
it('keeps a failed resize draft available for correction and reenables the fields', async () => {
  const f = fixture()
  fireEvent.input(f.input, { target: { value: '9' } })
  flush()
  fireEvent.click(f.view.getByRole('button', { name: 'Apply size' }))
  flush()
  f.fail(new Error('Resize failed'))
  await waitFor(() => {
    flush()
    expect(f.input.disabled).toBe(false)
    expect(f.input.value).toBe('9')
    expect(f.view.getByText('Resize failed')).toBeTruthy()
  })
})
