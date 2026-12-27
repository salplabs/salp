import { fireEvent, render } from '@solidjs/testing-library'
import { defaultBezierHandles } from '@salpland/editor-model'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelAnimationGraph } from '../../../app/features/model/runtime/useModelEditPanel'
import type { ModelController } from './useModelRuntime'
import { ModelGraph } from './ModelGraph'

function pointer(target: Element, type: string, values: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { button: 0, pointerId: 1, clientX: 36, clientY: 100, ...values })
  fireEvent(target, event)
  flush()
}
function fixture(overrides: Partial<ModelAnimationGraph> = {}) {
  const [clip, setClip] = createSignal('idle')
  const graph: ModelAnimationGraph = {
    seek: vi.fn(),
    selectKey: vi.fn(),
    setChannel: vi.fn(),
    commitKey: vi.fn(),
    interpolate: vi.fn(),
    commitHandle: vi.fn(),
    linkHandles: vi.fn(),
    status: null,
    duration: 1,
    currentTime: 0,
    bone: 'root',
    get clipId() {
      return clip()
    },
    channel: 'position',
    selectedTime: 0,
    locked: false,
    keys: [
      { time: 0, value: [0, 0, 0], editable: true },
      { time: 1, value: [10, 10, 10], editable: true }
    ],
    samples: {
      times: [0, 0.5, 1],
      values: [
        [0, 0, 0],
        [5, 5, 5],
        [10, 10, 10]
      ]
    },
    ...overrides
  }
  const view = render(() => <ModelGraph api={{ graph } as ModelController} />)
  for (const element of view.container.querySelectorAll('circle, rect')) {
    Object.assign(element, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: () => false
    })
  }
  return { graph, view, setClip }
}
afterEach(() => vi.restoreAllMocks())
it('previews key time and value while dragging and commits one edit on release', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const f = fixture()
  try {
    const key = f.view.getByRole('button', { name: 'X value at 0 seconds' })
    const y = Number(key.getAttribute('cy'))
    pointer(key, 'pointerdown')
    pointer(key, 'pointermove', { clientX: 175, clientY: 80 })
    expect(f.graph.commitKey).not.toHaveBeenCalled()
    expect(Number(key.getAttribute('cx'))).toBeCloseTo(175)
    expect(Number(key.getAttribute('cy'))).toBeLessThan(y)
    expect(f.view.getByRole('status').textContent).toBe('0.25s')
    pointer(key, 'pointerup')
    expect(f.graph.commitKey).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ from: 0, to: 0.25, axis: 0 })
    )
    expect(
      capture.events.filter(event => /STRICT_READ|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code))
    ).toEqual([])
  } finally {
    f.view.unmount()
    capture.stop()
  }
})
it('previews Bézier handles and sampled curves before committing the gesture', () => {
  const f = fixture({
    keys: [
      {
        time: 0,
        value: [0, 0, 0],
        editable: true,
        interpolation: 'bezier',
        bezier: defaultBezierHandles(0, 1)
      },
      { time: 1, value: [10, 10, 10], editable: true }
    ]
  })
  try {
    const handle = f.view.container.querySelector('[data-bezier-handle="X-right"]')!
    const beforeX = handle.getAttribute('cx'),
      beforeY = handle.getAttribute('cy')
    pointer(handle, 'pointerdown', { clientX: 220 })
    const curve = f.view.container.querySelector('polyline')!
    const beforeCurve = curve.getAttribute('points')
    pointer(handle, 'pointermove', { clientX: 250, clientY: 80 })
    expect(handle.getAttribute('cx')).not.toBe(beforeX)
    expect(handle.getAttribute('cy')).not.toBe(beforeY)
    expect(f.view.container.querySelector('polyline')!.getAttribute('points')).not.toBe(beforeCurve)
    expect(f.graph.commitHandle).not.toHaveBeenCalled()
    pointer(handle, 'pointerup')
    expect(f.graph.commitHandle).toHaveBeenCalledExactlyOnceWith(
      0,
      0,
      'right',
      expect.objectContaining({ time: expect.any(Number), value: expect.any(Number) })
    )
    expect(f.graph.commitKey).not.toHaveBeenCalled()
  } finally {
    f.view.unmount()
  }
})
it.each(['pointercancel', 'lostpointercapture'])('cancels graph edits on %s', event => {
  const f = fixture()
  try {
    const key = f.view.getByRole('button', { name: 'Keyframe at 0 seconds' })
    pointer(key, 'pointerdown')
    pointer(key, 'pointermove', { clientX: 175 })
    pointer(key, event)
    pointer(key, 'pointerup')
    expect(f.graph.commitKey).not.toHaveBeenCalled()
  } finally {
    f.view.unmount()
  }
})
it('retires a pending graph drag when the active clip changes', () => {
  const f = fixture()
  try {
    const key = f.view.getByRole('button', { name: 'Keyframe at 0 seconds' })
    pointer(key, 'pointerdown')
    pointer(key, 'pointermove', { clientX: 175 })
    f.setClip('walk')
    flush()
    pointer(key, 'pointerup')
    expect(f.graph.commitKey).not.toHaveBeenCalled()
  } finally {
    f.view.unmount()
  }
})
it.each([
  [null, null, null],
  [1, 2, 3]
] as const)('retimes raw and pre/post keys without changing their values (%j)', (x, y, z) => {
  const f = fixture({ keys: [{ time: 0, value: [x, y, z], editable: false }] })
  try {
    const key = f.view.getByRole('button', { name: 'Keyframe at 0 seconds' })
    fireEvent.keyDown(key, { key: 'ArrowRight' })
    fireEvent.keyDown(key, { key: 'ArrowUp' })
    pointer(key, 'pointerdown')
    pointer(key, 'pointermove', { clientX: 175, clientY: 80 })
    pointer(key, 'pointerup')
    expect(vi.mocked(f.graph.commitKey).mock.calls).toEqual([
      [{ from: 0, to: 0.01 }],
      [{ from: 0, to: 0.25 }]
    ])
  } finally {
    f.view.unmount()
  }
})
it('does not edit locked graph keys through keyboard or pointer input', () => {
  const f = fixture({ locked: true })
  try {
    const key = f.view.getByRole('button', { name: 'Keyframe at 0 seconds' })
    fireEvent.keyDown(key, { key: 'ArrowRight' })
    pointer(key, 'pointerdown')
    pointer(key, 'pointermove', { clientX: 175 })
    pointer(key, 'pointerup')
    expect(f.graph.commitKey).not.toHaveBeenCalled()
  } finally {
    f.view.unmount()
  }
})

it('shows handles after a keyboard nudge rounds to the stored time', () => {
  const f = fixture({
    selectedTime: 0.28 + 0.01,
    keys: [
      {
        time: 0.29,
        value: [0, 0, 0],
        editable: true,
        interpolation: 'bezier',
        bezier: defaultBezierHandles(0.29, 1)
      },
      { time: 1, value: [10, 10, 10], editable: true }
    ]
  })
  try {
    expect(f.view.container.querySelector('[data-bezier-handle="X-right"]')).not.toBeNull()
  } finally {
    f.view.unmount()
  }
})
