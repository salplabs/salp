import type { StructureOperation } from '@salplabs/agent-host/structureContracts'
import type { McStructureBlock, McStructureEdit } from '@salplabs/ide-runtime/protocol'

/**
 * What the agent's structure tools need from the structure feature: the Rust structure engine,
 * block-state transforms and a flat-color voxel renderer. The feature contributes the
 * implementation (`agentToolkits` in its contribution), so workbench code never imports editor
 * packages itself.
 */

export type { StructureOperation } from '@salplabs/agent-host/structureContracts'

export type StructureSize = [number, number, number]

/** Raw primary blocks, with -1 for void. `cells` uses Bedrock ZYX order: ((x * Y) + y) * Z + z. */
export type StructureGrid = {
  size: StructureSize
  palette: McStructureBlock[]
  cells: Int32Array
  /** Jigsaw blocks with the direction they face. Connector fields stay in the file's NBT. */
  jigsaws: { at: StructureSize; facing: string }[]
  entities: { identifier: string; position: [number, number, number] }[]
}

export type StructureBox = { min: StructureSize; max: StructureSize }

export type StructureView =
  | 'isometric'
  | 'isometric_back'
  | 'top'
  | 'north'
  | 'south'
  | 'east'
  | 'west'

export type StructureFrame = { image: ImageData; label: string }

export type StructureEditOutcome = {
  edits: McStructureEdit[]
  /** Cells whose block or connector changed. */
  changed: number
}

export type StructureToolkit = {
  id: 'structure'
  /** Largest structure, in blocks, the agent tools read or edit at once. */
  maxBlocks: number
  create(size: StructureSize, fill?: McStructureBlock): Promise<Uint8Array>
  read(bytes: Uint8Array): Promise<StructureGrid>
  resize(bytes: Uint8Array, size: StructureSize): Promise<Uint8Array>
  write(bytes: Uint8Array, edits: readonly McStructureEdit[]): Promise<Uint8Array>
  /** Block identifiers the project knows: vanilla plus its own blocks. Null when unavailable. */
  knownBlocks(project: {
    /** The layered index's library; without it, the release's alone. */
    requestWorldBlocks?(): Promise<import('@salplabs/ide-runtime/browser').WorldBlocks>
  }): Promise<ReadonlySet<string> | null>
  /** A block, null for structure void, or an error message. */
  parseBlock(spec: string, palette: ReadonlyMap<string, string>): McStructureBlock | null | string
  /** Apply operations in order; mutate `grid` only on success. Invalid or over-budget batches leave it unchanged. */
  applyOperations(input: {
    grid: StructureGrid
    operations: readonly StructureOperation[]
    palette: ReadonlyMap<string, string>
    known: ReadonlySet<string> | null
  }): StructureEditOutcome | string
  render(
    grid: StructureGrid,
    input: { views: readonly StructureView[]; box?: StructureBox; cutY?: number }
  ): Promise<StructureFrame[]>
}

/** `minecraft:oak_log[pillar_axis=y]`, the same notation EditStructure accepts. */
export function blockLabel(block: McStructureBlock): string {
  const states = Object.entries(block.states ?? {})
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
  return states.length ? `${block.name}[${states.join(',')}]` : block.name
}
