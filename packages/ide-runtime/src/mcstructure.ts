import type {
  McStructureBlock,
  McStructureEdit,
  McStructurePreview,
  McStructureSize
} from './contracts'
import { detectRuntimeKind } from './runtimeKind'

export type { McStructurePathOptions } from './mcstructurePath'
export { validateMcstructurePath } from './mcstructurePath'

export type McStructureCreateOptions = Omit<
  import('@salplabs/protocol').StructureCreateRequest,
  'size' | 'initialBlock'
> & {
  size: McStructureSize
  initialBlock?: McStructureBlock
}

/** A retained Rust-backed document; only previews and edit batches cross the host boundary. */
export type McStructureSession = {
  preview: () => Promise<McStructurePreview>
  /**
   * Receive progressively meshed regions without creating document history.
   * `complete` is true once every region of the current scene was requested,
   * even when some batches produced no new geometry.
   */
  subscribePreview?: (
    listener: (preview: McStructurePreview, complete?: boolean) => void,
    onError?: (error: unknown) => void
  ) => () => void
  applyEdits: (edits: McStructureEdit[]) => Promise<McStructurePreview>
  readBlocks?: (
    min: [number, number, number],
    max: [number, number, number],
    layer?: 'primary' | 'secondary'
  ) => Promise<import('@salplabs/protocol').WorldBlockReadResult>
  undo: () => Promise<McStructurePreview | null>
  redo: () => Promise<McStructurePreview | null>
  resize: (size: McStructureSize) => Promise<McStructurePreview>
  write: () => Promise<Uint8Array>
  close: () => Promise<void>
}

export async function parseMcstructure(bytes: Uint8Array): Promise<McStructurePreview> {
  if (detectRuntimeKind() === 'tauri') {
    const { parseNativeMcstructure } = await import('./tauriAdapter')
    return parseNativeMcstructure(bytes)
  }
  const { parseWebMcstructure } = await import('./webAdapter')
  return parseWebMcstructure(bytes)
}

export async function createMcstructure(options: McStructureCreateOptions): Promise<Uint8Array> {
  if (detectRuntimeKind() === 'tauri') {
    const { createNativeMcstructure } = await import('./tauriAdapter')
    return createNativeMcstructure(options)
  }
  const { createWebMcstructure } = await import('./webAdapter')
  return createWebMcstructure(options)
}

export async function applyMcstructureEdits(
  bytes: Uint8Array,
  edits: McStructureEdit[]
): Promise<Uint8Array> {
  if (detectRuntimeKind() === 'tauri') {
    const { applyNativeMcstructureEdits } = await import('./tauriAdapter')
    return applyNativeMcstructureEdits(bytes, edits)
  }
  const { applyWebMcstructureEdits } = await import('./webAdapter')
  return applyWebMcstructureEdits(bytes, edits)
}

export async function openMcstructureSession(bytes: Uint8Array): Promise<McStructureSession> {
  if (detectRuntimeKind() === 'tauri') {
    const { openNativeMcstructureSession } = await import('./tauriAdapter')
    return openNativeMcstructureSession(bytes)
  }
  const { openWebMcstructureSession } = await import('./webAdapter')
  return openWebMcstructureSession(bytes)
}
