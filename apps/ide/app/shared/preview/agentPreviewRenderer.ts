import {
  AmbientLight,
  Box3,
  Color,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGLRenderer,
  type Object3D
} from 'three'
import { RigidMesh } from '@salpland/model-viewer/three'
import {
  VisualPreviewError,
  type PreviewFrame,
  type PreviewView
} from '~/workbench/agent/visualToolkit'
import { releaseAll } from '~/workbench/resources/resourceOwnership'

const directions: Record<PreviewView, [number, number, number]> = {
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0.001],
  isometric: [1, 0.65, 1]
}

/** Each request owns its renderer/camera; no animation loop, controls, audio or editor state. */
export async function renderAgentFrames(input: {
  root: Object3D
  frames: readonly { label: string; time: number; view: PreviewView }[]
  beforeFrame(time: number, camera: OrthographicCamera): void | Promise<void>
  afterCamera?(camera: OrthographicCamera): void
  isCurrent(): boolean
  /** Leave the background transparent, for thumbnails over UI surfaces. */
  transparent?: boolean
  /** A camera direction to use instead of each frame's view. */
  direction?: [number, number, number]
  /** Square frame size in pixels. Defaults to 256. */
  size?: number
}): Promise<PreviewFrame[]> {
  const size = input.size ?? 256
  let renderer: WebGLRenderer | undefined
  try {
    if (
      input.frames.length > 4 ||
      input.frames.some(frame => !Number.isFinite(frame.time) || frame.time < 0 || frame.time > 30)
    )
      throw new Error('Preview rendering supports at most four bounded time/view frames.')
    if (!input.isCurrent()) throw new Error('The preview request was retired.')
    if (typeof document === 'undefined')
      throw new VisualPreviewError(
        'PREVIEW_UNAVAILABLE',
        'WebGL preview rendering is unavailable in this environment.'
      )
    try {
      renderer = new WebGLRenderer({
        // Multisampling against a transparent clear leaves light fringes on cutout edges.
        antialias: false,
        alpha: !!input.transparent,
        preserveDrawingBuffer: true
      })
    } catch {
      throw new VisualPreviewError(
        'PREVIEW_UNAVAILABLE',
        'WebGL could not create an isolated preview renderer.'
      )
    }
    renderer.setPixelRatio(1)
    renderer.setSize(size, size, false)
    const scene = new Scene()
    if (input.transparent) renderer.setClearColor(0x000000, 0)
    else scene.background = new Color('#252a33')
    scene.add(new AmbientLight(0xffffff, 2), input.root)
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 100000)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const context = canvas.getContext('2d')
    if (!context)
      throw new VisualPreviewError('PREVIEW_UNAVAILABLE', 'Canvas preview capture is unavailable.')
    const frames: PreviewFrame[] = []
    for (const frame of input.frames) {
      if (!input.isCurrent()) throw new Error('The preview request was retired.')
      await input.beforeFrame(frame.time, camera)
      if (!input.isCurrent()) throw new Error('The preview request was retired.')
      input.root.updateWorldMatrix(true, true)
      // Posed bounds read the rig, which otherwise updates only when drawn.
      input.root.traverse(object => {
        if (object instanceof RigidMesh) object.updatePose()
      })
      // Only what is drawn: hidden bone and locator markers would shrink the model.
      const box = new Box3()
      input.root.traverseVisible(object => {
        // A rig hides bones in its shader: measure only the ones drawn.
        if (object instanceof RigidMesh) object.expandByVisible(box)
        else if ((object as { isMesh?: boolean }).isMesh) box.expandByObject(object, true)
      })
      const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3())
      const extent = box.isEmpty() ? 16 : Math.max(1, box.getSize(new Vector3()).length())
      if (!Number.isFinite(extent) || !center.toArray().every(Number.isFinite))
        throw new Error('Preview bounds are not finite.')
      const half = extent * (input.transparent ? 0.5 : 0.6)
      camera.left = camera.bottom = -half
      camera.right = camera.top = half
      camera.position
        .copy(center)
        .addScaledVector(
          new Vector3(...(input.direction ?? directions[frame.view])).normalize(),
          extent * 3
        )
      camera.lookAt(center)
      camera.updateProjectionMatrix()
      camera.updateMatrixWorld()
      input.afterCamera?.(camera)
      renderer.render(scene, camera)
      context.clearRect(0, 0, size, size)
      context.drawImage(renderer.domElement, 0, 0)
      frames.push({ image: context.getImageData(0, 0, size, size), label: frame.label })
    }
    return frames
  } finally {
    input.root.removeFromParent()
    if (renderer)
      releaseAll([
        { release: () => renderer!.dispose() },
        { release: () => renderer!.forceContextLoss() }
      ])
  }
}
