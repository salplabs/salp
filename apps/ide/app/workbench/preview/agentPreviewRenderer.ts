import { Box3, OrthographicCamera, Vector3, type Object3D } from '@salplabs/scene'
import { openEntityCapture, RigidMesh } from '@salplabs/model-viewer/scene'
import {
  VisualPreviewError,
  type PreviewFrame,
  type PreviewView
} from '~/workbench/agent/tools/visualToolkit'

const directions: Record<PreviewView, [number, number, number]> = {
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0.001],
  isometric: [1, 0.65, 1]
}

/** Each request owns its renderer/camera; no animation loop, controls, audio or editor state. */
export async function renderAgentFrames(
  input: (
    | {
        root: Object3D
        direct?: never
      }
    | {
        root?: never
        direct: {
          expandBounds(box: Box3): void
          draw(camera: OrthographicCamera, size: number): Promise<HTMLCanvasElement>
        }
      }
  ) & {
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
  }
): Promise<PreviewFrame[]> {
  const size = input.size ?? 256
  let renderer: Awaited<ReturnType<typeof openEntityCapture>> | undefined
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
        'GPU preview rendering is unavailable in this environment.'
      )
    if (!input.direct) {
      try {
        renderer = await openEntityCapture(size, size, !!input.transparent)
      } catch {
        throw new VisualPreviewError(
          'PREVIEW_UNAVAILABLE',
          'No GPU could create an isolated model preview.'
        )
      }
    }
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 100000)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const context = canvas.getContext('2d')
    if (!context)
      throw new VisualPreviewError('PREVIEW_UNAVAILABLE', 'Canvas preview capture is unavailable.')
    const frames: PreviewFrame[] = []
    const box = new Box3()
    const center = new Vector3()
    const scratch = new Vector3()
    function expand(object: Object3D) {
      if (object instanceof RigidMesh) object.expandByVisible(box)
      else if ((object as { isMesh?: boolean }).isMesh) box.expandByObject(object, true)
    }
    for (const frame of input.frames) {
      if (!input.isCurrent()) throw new Error('The preview request was retired.')
      await input.beforeFrame(frame.time, camera)
      if (!input.isCurrent()) throw new Error('The preview request was retired.')
      box.makeEmpty()
      if (input.direct) input.direct.expandBounds(box)
      else {
        input.root.updateWorldMatrix(true, true)
        input.root.traverseVisible(expand)
      }
      box.getCenter(center)
      const extent = box.isEmpty() ? 16 : Math.max(1, box.getSize(scratch).length())
      if (
        !Number.isFinite(extent) ||
        !Number.isFinite(center.x) ||
        !Number.isFinite(center.y) ||
        !Number.isFinite(center.z)
      )
        throw new Error('Preview bounds are not finite.')
      const half = extent * (input.transparent ? 0.5 : 0.6)
      camera.left = camera.bottom = -half
      camera.right = camera.top = half
      camera.position
        .copy(center)
        .addScaledVector(
          scratch.fromArray(input.direction ?? directions[frame.view]).normalize(),
          extent * 3
        )
      camera.lookAt(center)
      camera.updateProjectionMatrix()
      camera.updateMatrixWorld()
      input.afterCamera?.(camera)
      let image: HTMLCanvasElement
      if (input.direct) {
        image = await input.direct.draw(camera, size)
        if (!input.isCurrent()) throw new Error('The preview request was retired.')
      } else {
        if (renderer!.lost)
          throw new VisualPreviewError('PREVIEW_UNAVAILABLE', 'Model preview device lost.')
        image = renderer!.draw(input.root, camera)
      }
      context.clearRect(0, 0, size, size)
      context.drawImage(image, 0, 0)
      frames.push({ image: context.getImageData(0, 0, size, size), label: frame.label })
    }
    return frames
  } finally {
    renderer?.dispose()
  }
}
