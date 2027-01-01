import { toStructureCreateRequest } from './structureRequests'
import type {
  McStructureBlock,
  McStructureEdit,
  McStructurePreview,
  McStructureSize
} from './contracts'
import { worldService } from './runtimeService'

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
  const [client, { normalizeStructurePreview }] = await Promise.all([
    worldService(),
    import('./structureService')
  ])
  return normalizeStructurePreview(
    await client.request({
      domain: 'world',
      request: { type: 'parseStructure', contents: bytes }
    })
  )
}

export async function createMcstructure(options: McStructureCreateOptions): Promise<Uint8Array> {
  const client = await worldService()
  return (
    await client.request({
      domain: 'world',
      request: { type: 'createStructure', ...toStructureCreateRequest(options) }
    })
  ).contents
}

export async function applyMcstructureEdits(
  bytes: Uint8Array,
  edits: McStructureEdit[]
): Promise<Uint8Array> {
  const client = await worldService()
  return (
    await client.request({
      domain: 'world',
      request: { type: 'applyStructureEdits', contents: bytes, edits }
    })
  ).contents
}

export async function openMcstructureSession(bytes: Uint8Array): Promise<McStructureSession> {
  const [client, { openServiceStructureSession }] = await Promise.all([
    worldService(),
    import('./structureService')
  ])
  return openServiceStructureSession(client, bytes)
}
