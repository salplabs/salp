import type { ModelPreviewOverlay } from '@salpland/model-viewer/editor'

/** Read-only coordinates extracted from a server-side Bedrock definition. */
export type ServerCoordinateOverlay = ModelPreviewOverlay & {
  category: string
  label: string
  sourcePointer: string
}

export type ServerCoordinateOverlayLegend = {
  category: string
  label: string
  color: number
}

export type ServerCoordinatePreviewData = {
  overlays: ServerCoordinateOverlay[]
  legend: ServerCoordinateOverlayLegend[]
}

export type ServerCoordinatePreviewExtractor = (value: unknown) => ServerCoordinatePreviewData
