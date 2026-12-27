import type {
  JigsawConnectorPatch,
  McStructureEdit,
  McStructurePreview,
  McStructureSession
} from '@salpland/ide-runtime/protocol'

const preview = {
  size: { x: 1, y: 1, z: 1 },
  palette: [],
  quads: [],
  primaryBlockIndices: [0],
  secondaryBlockIndices: [-1]
} as unknown as McStructurePreview

type Connector = { facing?: string | null; rotation?: number | null; data: Record<string, unknown> }

export const encodeConnector = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
export const decodeConnector = (bytes: Uint8Array): Connector =>
  JSON.parse(new TextDecoder().decode(bytes))

/** Structure sessions over a file holding one connector as JSON. */
export function connectorSessions() {
  const patches: JigsawConnectorPatch[] = []
  /** The connector as the newest session has it, unsaved edits included. */
  let current: Connector | null = null
  const open = async (bytes: Uint8Array): Promise<McStructureSession> => {
    let state = (current = decodeConnector(bytes))
    const undone: Connector[] = [],
      redone: Connector[] = []
    const move = (from: Connector[], to: Connector[]) => async () => {
      const next = from.pop()
      if (!next) return null
      to.push(state)
      current = state = next
      return preview
    }
    return {
      preview: async () => preview,
      applyEdits: async (edits: McStructureEdit[]) => {
        undone.push(state)
        redone.length = 0
        for (const { jigsaw } of edits) {
          patches.push(jigsaw!)
          const { facing = state.facing, rotation = state.rotation, ...data } = jigsaw!
          current = state = { facing, rotation, data: { ...state.data, ...data } }
        }
        return preview
      },
      undo: move(undone, redone),
      redo: move(redone, undone),
      resize: async () => preview,
      write: async () => encodeConnector(state),
      close: async () => {}
    }
  }
  return { open, patches, connector: () => current }
}
