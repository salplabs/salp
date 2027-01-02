import { ModelOutlines } from './scene/modelOutlines'
import { type FrameLoop, frameLoop } from '@salplabs/pyrosome/orbit'
import { rgba } from './fixtures/rgba'
import { EntityDrawList } from './scene/entityDrawList'
import * as captureApi from './scene/entityCapture'
import type { Camera, Object3D } from '@salplabs/scene'
import { EditorMarkers } from './scene/editorMarkers'
import {
  BufferGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Scene,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Vector3,
  type Mesh
} from '@salplabs/scene'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ParticleRuntime } from '@salplabs/particle-renderer'
import { Animator } from './animations/animator'
import type { Mat4 } from './core/types'
import { ModelEditorViewport } from './main'
import { Model } from './model'
import type { IGeoSchema } from './schema/model'

describe('ModelEditorViewport scheduling', () => {
  it('keeps event delivery independent of playback reads and listener changes', () => {
    const animator = new Animator({ getBoneMap: () => new Map() } as never)
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, { model: { animator } })
    animator.addAnimation('walk', {
      animation_length: 2,
      sound_effects: { '0': { effect: 'early' }, '0.5': { effect: 'step' } },
      timeline: { '0.25': 'first', '0.75': ['second', 'third'], '1': 'late' }
    })
    animator.play('walk')
    animator.tick(0.1)
    const observer = vi.fn()
    animator.onEvent = observer
    animator.tick(0.5)
    expect(viewport.getAnimationState()).toEqual(viewport.getAnimationState())
    animator.tick(0.2)
    animator.onEvent = undefined
    animator.tick(0.3)
    expect(observer.mock.calls).toEqual([
      ['sounds', 'step'],
      ['timeline', 'first'],
      ['timeline', 'second'],
      ['timeline', 'third']
    ])
  })

  it('reports a background clip holding its pose while the selected clip runs', () => {
    const animator = new Animator({ getBoneMap: () => new Map() } as never)
    animator.addAnimation('hold', { loop: 'hold_on_last_frame', animation_length: 0.2 })
    animator.addAnimation('walk', { animation_length: 1 })
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, { model: { animator } })
    animator.play('hold')
    animator.play('walk')
    animator.tick(0.3)
    expect(viewport.getAnimationState()).toMatchObject({
      id: 'walk',
      playing: true,
      playingIds: ['hold', 'walk'],
      pausedIds: ['hold']
    })
  })

  it('draws the changes made together once, before the browser can show an empty canvas', async () => {
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    const render = vi.fn(() => false)
    const requestFrame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', requestFrame)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    try {
      Object.assign(viewport, {
        renderer: { setSize: vi.fn() },
        updateCameraAspect: vi.fn(),
        transformControls: { setSpace: vi.fn() },
        frames: frameLoop(render)
      })
      viewport.setSize(200, 100)
      viewport.setTransformSpace('world')
      expect(render).not.toHaveBeenCalled()
      await Promise.resolve()
      expect(render).toHaveBeenCalledOnce()
      expect(requestFrame).not.toHaveBeenCalled()
      viewport.setTransformSpace('local')
      await Promise.resolve()
      expect(render).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('starts playback after idle without advancing through the idle interval', () => {
    const animator = new Animator({ getBoneMap: () => new Map() } as never)
    const onEvent = (animator.onEvent = vi.fn())
    animator.addAnimation('start', {
      animation_length: 1,
      sound_effects: { '0': { effect: 'start' } }
    })
    const viewport = Object.create(ModelEditorViewport.prototype) as {
      render(seconds: number): boolean
      playAnimation(id: string): boolean
    }
    const onRender = vi.fn()
    Object.assign(viewport, {
      onRender,
      model: {
        animator,
        get shouldTick() {
          return animator.shouldTick
        },
        tick: (delta: number) => animator.tick(delta)
      },
      scene: new Scene(),
      renderer: { render: vi.fn() },
      updatePivotMarker: vi.fn(),
      stepCameraTween: vi.fn(),
      cameraTween: null,
      frames: frameLoop(seconds => viewport.render(seconds), Infinity)
    })
    const pending: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => pending.push(frame))
    vi.stubGlobal('cancelAnimationFrame', () => pending.pop())
    const frames = (viewport as unknown as { frames: FrameLoop }).frames
    try {
      frames.request()
      pending.pop()!(100)
      expect(pending).toHaveLength(0)
      viewport.playAnimation('start')
      pending.pop()!(4320)
      expect(animator.getAnimation('start')!.currentTime).toBe(0)
      pending.pop()!(4328.33)
      expect(animator.getAnimation('start')!.currentTime).toBeCloseTo(0.00833)
      expect(onEvent.mock.calls).toEqual([['sounds', 'start']])
      expect(animator.isClipPlaying('start')).toBe(true)
      expect(onRender).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  class PreviewModel extends Model {
    protected override async loadTexture() {
      return rgba(16, 16, new Uint8Array(16 * 16 * 4).fill(255))
    }
  }

  it.each(['base', 'alias'])('releases a late %s texture after disposal', async delayed => {
    const base = { ...rgba(16, 16), dispose: vi.fn() }
    const alias = { ...rgba(16, 16), dispose: vi.fn() }
    let release!: () => void
    const pending = new Promise<void>(resolve => {
      release = resolve
    })
    let start!: () => void
    const started = new Promise<void>(resolve => {
      start = resolve
    })
    class DelayedModel extends Model {
      protected override async loadTexture(url: string) {
        if (url === delayed) {
          start()
          await pending
        }
        return url === 'base' ? base : alias
      }
    }
    const model = new DelayedModel({ bones: [] }, 'base', { textures: { other: 'alias' } })
    const creating = model.create()
    await started
    model.dispose()
    release()
    await creating
    expect(model.getCompiledGeometry()).toBeUndefined()
    expect(base.dispose).toHaveBeenCalledOnce()
    expect(alias.dispose).toHaveBeenCalledTimes(delayed === 'alias' ? 1 : 0)
  })

  it('borrows replacement compiler columns without replacing the GPU mesh on dense edits', async () => {
    const source = (x: number): IGeoSchema => ({
      bones: [{ name: 'a', cubes: [{ origin: [x, 0, 0], size: [8, 8, 8], uv: [0, 0] }] }]
    })
    const model = new PreviewModel(source(0), 'skin.png')
    await model.create()
    const list = new EntityDrawList(true),
      camera = new OrthographicCamera()
    const before = list.collect(model.getGroup(), camera)[0]!.mesh
    const positions = before.positions
    model.updateGeometry(source(100), [{ kind: 'cube-geometry', bone: 'a', cube: 0 }])
    const after = list.collect(model.getGroup(), camera)[0]!.mesh
    expect(after).toBe(before)
    expect(after.positions).not.toBe(positions)
    expect(after.positions).toBe(model.getCompiledGeometry()!.positions)
    expect(after.normals).toBe(model.getCompiledGeometry()!.normals)
    expect(after.edits![0]!.version).toBeGreaterThan(0)
    model.dispose()
  })

  it('rebuilds a panel highlight when the geometry gains faces', async () => {
    const cube = { size: [1, 1, 1], uv: [0, 0] } as const
    const source = (count: number): IGeoSchema => ({
      bones: [{ name: 'body', cubes: Array(count).fill(cube) }]
    })
    const model = new PreviewModel(source(1), 'skin.png')
    await model.create()
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, {
      model,
      displayOptions: { wireframe: false },
      outlines: new ModelOutlines(),
      requestRendering: vi.fn(),
      setHoverHit: vi.fn(),
      attachEditSelection: vi.fn()
    })
    const overlay = () => model.getGroup().getObjectByName('#bedrock-edge-overlay') as Mesh
    viewport.setHighlightedBones(['body'])
    expect(overlay().geometry.index!.count).toBe(48)
    viewport.updateGeometry(source(2), [{ kind: 'topology' }])
    viewport.setHighlightedBones(['body'])
    expect(overlay().geometry.index!.count).toBe(96)
    viewport.setHighlightedBones([])
    model.dispose()
  })

  it('rebuilds the wireframe when a UV hint adds a face but keeps it for a local UV move', async () => {
    const source = (south: boolean, u: number): IGeoSchema => ({
      bones: [
        {
          name: 'body',
          cubes: [
            {
              size: [1, 1, 1],
              uv: {
                north: { uv: [u, 0] },
                ...(south ? { south: { uv: [1, 0] as [number, number] } } : {})
              }
            }
          ]
        }
      ]
    })
    const model = new PreviewModel(source(false, 0), 'skin.png')
    await model.create()
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    const outlines = new ModelOutlines()
    outlines.wireframe(model, true)
    Object.assign(viewport, {
      model,
      outlines,
      displayOptions: { wireframe: true },
      requestRendering: vi.fn(),
      clearOnionSkin: vi.fn(),
      setHoverHit: vi.fn(),
      attachEditSelection: vi.fn()
    })
    const overlay = () => model.getGroup().getObjectByName('#bedrock-edge-overlay') as Mesh
    const initial = overlay()
    const hint = [{ kind: 'cube-uv', bone: 'body', cube: 0 }] as const
    expect(overlay().geometry.index!.count).toBe(8)
    viewport.updateGeometry(source(false, 2), hint)
    expect(overlay()).toBe(initial)
    viewport.updateGeometry(source(true, 2), hint)
    expect(overlay().geometry.index!.count).toBe(16)
    expect(initial.parent).toBeNull()
    outlines.dispose()
    model.dispose()
  })

  it('captures an undistorted square with an orthographic camera and restores the viewport', async () => {
    const camera = new OrthographicCamera(-2, 2, 1, -1)
    camera.zoom = 2
    camera.updateProjectionMatrix()
    const before = camera.projectionMatrix.clone()
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    const scene = new Scene()
    Object.assign(viewport, { camera, model: { getGroup: () => scene } })
    const drawImage = vi.fn()
    const element = { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement
    const draw = vi.fn((_root: Object3D, _camera: Camera) => element),
      dispose = vi.fn()
    const open = vi
      .spyOn(captureApi, 'openEntityCapture')
      .mockResolvedValue({ lost: false, draw, dispose })
    vi.stubGlobal('document', { createElement: () => element })
    try {
      const session = await viewport.openFrameCapture(160, 160)
      expect(session?.frame()).toBe(element)
      session?.frame()
      session?.dispose()
      expect(open).toHaveBeenCalledOnce()
      expect(dispose).toHaveBeenCalledOnce()
      expect(drawImage).toHaveBeenCalledTimes(2)
      const projection = draw.mock.calls[0]![1].projectionMatrix.elements
      expect(projection[0]! / projection[5]!).toBeCloseTo(1)
      expect(camera.projectionMatrix).toEqual(before)
      expect(camera.zoom).toBe(2)
    } finally {
      open.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('picks a locator only when its marker is visible', async () => {
    const model = new PreviewModel(
      { bones: [{ name: 'body', locators: { hand: [0, 4, 0] } }] },
      'skin.png'
    )
    await model.create()
    model.getGroup().updateMatrixWorld(true)
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, {
      model,
      pointerFace: () => null,
      raycaster: new Raycaster(new Vector3(0, 4, 3), new Vector3(0, 0, -1))
    })
    const editMarkers = new EditorMarkers()
    Object.assign(viewport, { editMarkers })
    expect(viewport.pick(0, 0)).toBeNull()
    editMarkers.locators(model.locators.all, true)
    expect(viewport.pick(0, 0)).toEqual({ bone: 'body', cube: null, locator: 'hand' })
    model.dispose()
  })

  it('does not reframe the camera when editor overlays change', () => {
    const positionCamera = () => {
      throw new Error('camera must remain unchanged')
    }
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport & {
      disposed: boolean
      scene: Scene
      coordinateOverlayGroup: Group | null
      requestRendering: () => void
      positionCamera: () => void
    }
    viewport.disposed = false
    viewport.scene = new Scene()
    Object.assign(viewport, { coordinateOverlayGroup: null })
    viewport.requestRendering = () => undefined
    viewport.positionCamera = positionCamera
    viewport.setCoordinateOverlays([
      { id: 'point', kind: 'point', position: [1, 2, 3], color: 0xffffff }
    ])
    expect(viewport.coordinateOverlayGroup?.name).toBe('#coordinate-overlays')
  })

  it('outlines highlighted bones once per change and clears them', () => {
    const created: unknown[][] = []
    const overlay = new LineSegments(new BufferGeometry(), new LineBasicMaterial())
    const dispose = vi.spyOn(overlay.geometry, 'dispose')
    const scene = new Scene()
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    const outlines = new ModelOutlines()
    Object.assign(viewport, {
      outlines,
      model: {
        createEdgeOverlay(targets: unknown[]) {
          created.push(targets)
          scene.add(overlay)
          return overlay
        }
      },
      requestRendering: vi.fn()
    })
    viewport.setHighlightedBones(['leg0', 'leg1'])
    viewport.setHighlightedBones(['leg0', 'leg1'])
    expect(created).toEqual([
      [
        { bone: 'leg0', cube: null, subtree: true },
        { bone: 'leg1', cube: null, subtree: true }
      ]
    ])
    viewport.setHighlightedBones([])
    expect(dispose).toHaveBeenCalledOnce()
    expect(overlay.parent).toBeNull()
    outlines.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('does not require a continuous frame while animation and effects are idle', () => {
    const viewport = Object.create(ModelEditorViewport.prototype) as {
      model: {
        shouldTick: boolean
        animator: { effects: { editor: { runtime?: { effects: Set<unknown> } }; entity: {} } }
      }
      cameraTween: unknown
      needsContinuousRendering: () => boolean
    }
    viewport.model = { shouldTick: false, animator: { effects: { editor: {}, entity: {} } } }
    viewport.cameraTween = null
    expect(viewport.needsContinuousRendering()).toBe(false)
    viewport.model.shouldTick = true
    expect(viewport.needsContinuousRendering()).toBe(true)
    viewport.model.shouldTick = false
    viewport.model.animator.effects.editor.runtime = { effects: new Set([{}]) }
    expect(viewport.needsContinuousRendering()).toBe(true)
    viewport.model.animator.effects.editor.runtime = undefined
    viewport.cameraTween = {}
    expect(viewport.needsContinuousRendering()).toBe(true)
  })

  it("rests an entity's pose beside the editor's clips, leaving visibility to the editor", () => {
    const hidden = new Set<string>()
    const setEntity = vi.fn()
    const setEntityMaterial = vi.fn()
    const model = {
      bones: ['body', 'saddle', 'head'],
      hideBone: (name: string) => hidden.add(name),
      showBone: (name: string) => hidden.delete(name),
      setEntityMaterial,
      animator: { shouldTick: false, setEntity }
    }
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, {
      disposed: false,
      model,
      hiddenBones: new Set(['head']),
      entityState: null,
      setHoverHit: () => undefined,
      displayOptions: { wireframe: false },
      outlines: { rebuildHighlight: () => undefined, wireframe: vi.fn(), selection: vi.fn() },
      requestRendering: () => undefined
    })
    const clips = { 'animation.pig.setup': { bones: {} } }
    const state = {
      definition: {
        description: { scripts: { animate: ['animation.pig.setup'] } },
        controllers: {}
      },
      clips,
      hiddenBones: () => ['saddle'],
      material: 'entity_alphablend',
      texture: null
    }
    viewport.setEntityState(state)
    // A part the render controllers hide stays shown: the outliner owns visibility.
    ;(viewport as unknown as { applyBoneVisibility(): void }).applyBoneVisibility()
    expect([...hidden]).toEqual(['head'])
    // The entity runs on the animator's rest layer, never among the editor's clips.
    expect(setEntity).toHaveBeenLastCalledWith(state)
    // Model Studio keeps inferring blending from the alpha it paints.
    expect(setEntityMaterial).not.toHaveBeenCalled()
    viewport.setEntityState(null)
    expect(setEntity).toHaveBeenLastCalledWith(null)
  })

  it('marks the north side of the grid using the grid color', () => {
    const viewport = Object.create(ModelEditorViewport.prototype) as {
      scene: Scene
      groundGrid: Group | null
      displayOptions: { grid: boolean; wireframe: boolean }
      replaceGroundGrid: (centerColor: number, gridColor: number) => void
    }
    viewport.scene = new Scene()
    Object.assign(viewport, { groundGrid: null })
    viewport.displayOptions = { grid: true, wireframe: false }
    viewport.replaceGroundGrid(0x111111, 0xabcdef)

    const indicator = viewport.groundGrid?.getObjectByName('#ground-grid-north') as
      | LineSegments
      | undefined
    expect(indicator).toBeInstanceOf(LineSegments)
    expect((indicator!.material as LineBasicMaterial).color.getHex()).toBe(0xabcdef)
    const positions = [...indicator!.geometry.getAttribute('position').array]
    const zCoordinates = positions.filter((_, index) => index % 3 === 2)
    expect(Math.max(...zCoordinates)).toBe(-80)
    expect(Math.min(...zCoordinates)).toBe(-96)
    // A readable N viewed from the model toward north runs from its
    // south-east bottom corner to its north-west top corner after the
    // required 180-degree ground-plane rotation.
    const diagonal = positions.slice(6, 12)
    expect(diagonal).toEqual([3, 0, -80, -3, 0, -88])
  })
})

it('clears a failed particle runtime without touching its replacement', () => {
  const animator = new Animator({} as ConstructorParameters<typeof Animator>[0])
  const viewport = Object.create(ModelEditorViewport.prototype) as {
    disposed: boolean
    model: { animator: Animator }
    scene: Scene
    requestRendering(): void
    setEffectLayer(layer: 'editor', effects: { runtime: ParticleRuntime }): boolean
    clearEffectLayer(
      layer: 'editor',
      expected: { runtime: ParticleRuntime }
    ): { runtime: boolean; player: boolean }
  }
  viewport.disposed = false
  viewport.model = { animator }
  viewport.scene = new Scene()
  viewport.requestRendering = () => {}
  const runtime = new ParticleRuntime(),
    replacement = new ParticleRuntime()
  viewport.setEffectLayer('editor', { runtime })
  const release = runtime.dispose.bind(runtime)
  const failure = new Error('Particle unsubscribe failed')
  const dispose = vi.spyOn(runtime, 'dispose').mockImplementation(() => {
    release()
    throw failure
  })
  expect(() => viewport.clearEffectLayer('editor', { runtime })).toThrow(failure)
  expect(animator.effects.editor.runtime).toBeUndefined()
  expect(viewport.clearEffectLayer('editor', { runtime }).runtime).toBe(false)
  expect(dispose).toHaveBeenCalledOnce()
  viewport.setEffectLayer('editor', { runtime: replacement })
  expect(viewport.clearEffectLayer('editor', { runtime }).runtime).toBe(false)
  expect(animator.effects.editor.runtime).toBe(replacement)
  expect(viewport.clearEffectLayer('editor', { runtime: replacement }).runtime).toBe(true)
  expect(animator.effects.editor.runtime).toBeUndefined()
})

it('shows the model as an item and returns to the camera it left', () => {
  const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport & {
    modelStage: Group
    groundGrid: Group
    scene: Scene
    itemDisplay: { key: string } | null
  }
  const outlines = new ModelOutlines()
  const restored: unknown[] = []
  const moves: number[][] = []
  Object.assign(viewport, {
    disposed: false,
    colorMode: 'light',
    scene: new Scene(),
    canvasElement: { style: {} },
    modelStage: new Group(),
    groundGrid: new Group(),
    displayOptions: { grid: true, wireframe: false },
    itemDisplay: null,
    outlines,
    captureViewport: () => 'model camera',
    restoreViewport: (value: unknown) => restored.push(value),
    setProjection: () => undefined,
    moveCameraTo: (_center: unknown, direction: { toArray(): number[] }) =>
      moves.push(direction.toArray()),
    notifyCameraListeners: () => undefined,
    setHoverHit: () => undefined,
    requestRendering: () => undefined
  })
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1] as unknown as Mat4
  viewport.setItemDisplay({ key: 'gui', matrix: moved, view: 'back' })
  expect(viewport.modelStage.matrix.toArray()).toEqual(moved)
  expect(viewport.groundGrid.visible).toBe(false)
  // The frame follows the theme, and the onion skin the model.
  const frame = viewport.scene.getObjectByName('#item-display-frame') as unknown as {
    material: { color: { getHex(): number } }
  }
  const light = frame.material.color.getHex()
  viewport.setColorMode('dark')
  expect(frame.material.color.getHex()).not.toBe(light)
  // White on a white background would show nothing.
  const { color } = outlines.hoverOverlayMaterial
  expect(color.getHex()).toBe(0xffffff)
  viewport.setColorMode('light')
  expect(color.getHex()).toBe(0x1b1b1b)
  const onion = { animationId: 'walk', layers: [{ time: 0 }] }
  Object.assign(viewport, {
    model: {
      animator: { getAnimation: () => ({}) },
      createOnionGeometry: () => new BufferGeometry(),
      getGroup: () => viewport.modelStage
    }
  })
  viewport.setOnionSkin(onion)
  const ghost = viewport.scene.getObjectByName('#onion-skin')!.children[0] as LineSegments
  const releaseGeometry = vi.spyOn(ghost.geometry, 'dispose')
  const releaseMaterial = vi.spyOn(ghost.material as LineBasicMaterial, 'dispose')
  const setOnionSkin = vi.spyOn(viewport, 'setOnionSkin')
  // Editing the transform keeps the camera; another context moves it.
  viewport.setItemDisplay({ key: 'gui', matrix: moved, view: 'back' })
  viewport.setItemDisplay({ key: 'fixed', matrix: moved, view: 'front' })
  expect(moves).toEqual([
    [0, 0, 1],
    [0, 0, -1]
  ])
  expect(setOnionSkin).toHaveBeenLastCalledWith(onion)
  viewport.setItemDisplay(null)
  expect(setOnionSkin).toHaveBeenCalledTimes(3)
  expect(releaseGeometry).toHaveBeenCalledTimes(1)
  expect(releaseMaterial).toHaveBeenCalledTimes(1)
  viewport.setOnionSkin(null)
  expect(viewport.scene.getObjectByName('#onion-skin')).toBeUndefined()
  expect(restored).toEqual(['model camera'])
  expect(viewport.modelStage.matrix.toArray()).toEqual(new Group().matrix.toArray())
  expect(viewport.groundGrid.visible).toBe(true)
  expect(viewport.scene.getObjectByName('#item-display-frame')).toBeUndefined()
})

it.each(['perspective', 'orthographic'] as const)(
  'looks from where another %s viewport of the model was left',
  projection => {
    const open = () => {
      const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport & {
        camera: PerspectiveCamera | OrthographicCamera
        controls: { target: Vector3; object: unknown; update(): void }
      }
      const perspectiveCamera = new PerspectiveCamera(70, 1, 0.1, 1000)
      perspectiveCamera.position.set(40, 30, 40)
      const controls = {
        target: new Vector3(0, 8, 0),
        object: perspectiveCamera as unknown,
        update: () => viewport.camera.lookAt(controls.target)
      }
      Object.assign(viewport, {
        perspectiveCamera,
        orthographicCamera: new OrthographicCamera(-1, 1, 1, -1, -5000, 5000),
        camera: perspectiveCamera,
        controls,
        transformControls: {},
        cameraListeners: new Set(),
        cameraTween: null,
        updateCameraAspect() {},
        requestRendering() {}
      })
      controls.update()
      return viewport
    }
    const seen = ({ camera }: ReturnType<typeof open>) => {
      camera.updateMatrixWorld()
      camera.updateProjectionMatrix()
      return new Vector3(5, 3, -4).project(camera).toArray().slice(0, 2)
    }
    const left = open()
    left.setProjection(projection)
    left.camera.position.set(-20, 60, 10)
    left.controls.target.set(3, 4, 5)
    if (projection === 'orthographic') left.camera.zoom = 0.02
    left.controls.update()

    const opened = open()
    opened.setViewport(left.getViewport())
    expect(opened.controls.object).toBe(opened.camera)
    expect(opened.controls.target.toArray()).toEqual([3, 4, 5])
    seen(opened).forEach((value, index) => expect(value).toBeCloseTo(seen(left)[index]!, 6))
  }
)
