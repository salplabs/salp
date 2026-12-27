import type { McStructurePreview } from './contracts'

import type {
  JigsawPackDiagnostic,
  JigsawPreviewResult as WireJigsawPreviewResult
} from '@salpland/protocol'

/**
 * A jigsaw definition or structure set to preview. The language session
 * assembles it from its index: its jigsaw files, unsaved buffers included,
 * and the structure bytes it holds. Nothing is read or sent by the editor.
 */
export type JigsawPreviewInput = {
  sourcePath: string
  seed?: number
  /** Preview-only override of the definition's `max_depth`. */
  maxDepth?: number | null
  /** Unsaved structure templates, read in place of their saved bytes. */
  overlays?: readonly { path: string; bytes: Uint8Array }[]
}
export type JigsawPreviewDiagnostic = JigsawPackDiagnostic
export type JigsawPreviewResult = WireJigsawPreviewResult<McStructurePreview>
