import type { ModelViewerCameraView } from '../viewportCamera'
export const CAMERA_VIEW_DIRECTIONS: Record<
  Exclude<ModelViewerCameraView, 'side'>,
  [number, number, number]
> = {
  perspective: [-1, 0.8, -1],
  front: [0, 0, -1],
  back: [0, 0, 1],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  // A tiny horizontal offset keeps the orbit camera off its polar singularity
  // and makes the screen-up direction deterministic (front at the top).
  top: [0, 1, 1e-4],
  bottom: [0, -1, 1e-4]
}
