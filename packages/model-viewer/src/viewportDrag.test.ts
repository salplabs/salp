import { expect, it, vi } from 'vite-plus/test'
import { ModelEditorViewport } from './main'
import { ResizeHandles } from './scene/resizeHandles'

vi.mock('./scene/viewportRenderer', () => ({
  ViewportRenderer: class {
    setSize() {}
    setPixelRatio() {}
    render() {}
    dispose() {}
  }
}))
vi.mock('./scene/imageCache', () => ({
  loadSharedImage: async () => ({ data: new Uint8Array(4), width: 1, height: 1 })
}))

it('never commits a face drag to a newly selected cube', async () => {
  const canvas = Object.assign(new EventTarget(), {
    style: {},
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 })
  })
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }))
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.spyOn(ResizeHandles.prototype, 'pick').mockReturnValue({ axis: 0, side: 1 })
  const pointer = (type: string) =>
    Object.assign(new Event(type), { pointerId: 1, button: 0, clientX: 50, clientY: 50 })
  const commit = vi.fn()
  let viewport: ModelEditorViewport | undefined
  try {
    viewport = new ModelEditorViewport(
      canvas as unknown as HTMLCanvasElement,
      {
        bones: [
          {
            name: 'body',
            cubes: [0, 4].map(x => ({
              origin: [x, 0, 0],
              size: [2, 2, 2],
              uv: [0, 0]
            }))
          }
        ]
      },
      'skin.png',
      { width: 100, height: 100 }
    )
    await viewport.loadedModel
    viewport.setTransformEndListener(commit)
    viewport.setEditing({ bone: 'body', cube: 0 }, 'scale')
    canvas.dispatchEvent(pointer('pointerdown'))
    viewport.setEditing({ bone: 'body', cube: 1 }, 'scale')
    window.dispatchEvent(pointer('pointerup'))
    expect(commit).not.toHaveBeenCalled()

    canvas.dispatchEvent(pointer('pointerdown'))
    window.dispatchEvent(pointer('pointerup'))
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]![0]).toMatchObject({ selection: { cube: 1 }, resize: { axis: 0 } })
    expect(viewport.consumeTransformInteraction()).toBe(true)
    expect(viewport.consumeTransformInteraction()).toBe(false)
  } finally {
    viewport?.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('drops a pending pointer pick when hover is disabled before the next frame', async () => {
  const canvas = Object.assign(new EventTarget(), {
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 })
  })
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }))
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    frames.set(++id, frame)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key))
  let viewport: ModelEditorViewport | undefined
  try {
    viewport = new ModelEditorViewport(
      canvas as unknown as HTMLCanvasElement,
      { bones: [{ name: 'body' }] },
      'skin.png',
      { width: 100, height: 100 }
    )
    await viewport.loadedModel
    const pick = vi.spyOn(viewport, 'pick').mockReturnValue({ bone: 'body', cube: null })
    const listener = vi.fn()
    viewport.setHoverEnabled(true, listener)
    canvas.dispatchEvent(
      Object.assign(new Event('pointermove'), { buttons: 0, clientX: 50, clientY: 50 })
    )
    viewport.setHoverEnabled(false, listener)
    for (const frame of [...frames.values()]) frame(10)
    await Promise.resolve()
    expect(pick).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
  } finally {
    viewport?.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
