import type {
  JigsawConnectorPatch,
  McStructureBlock,
  McStructureEdit
} from '@salplabs/ide-runtime/protocol'
import type {
  StructureOperation,
  StructureTransform
} from '@salplabs/agent-host/structureContracts'
import { facingCode, isOrientedStateValue } from '@salplabs/ide-runtime/browser'
import { DEFAULT_BLOCK_VERSION } from '~/workbench/creation/blockVersion'
import {
  transformBuilderBlock,
  type BuilderTransform
} from '~/features/shared/voxelBuilderTransforms'
import {
  lineCells,
  MAX_OPERATION_CELLS,
  OperationTooLargeError,
  shapeCells,
  type ShapeKind
} from '~/features/voxel-studio/engine/shapes'
import type { Cell } from '~/features/voxel-studio/engine/studioTypes'
import type { StructureEditOutcome, StructureGrid } from '~/workbench/agent/tools/structureToolkit'

/** Structure void: the cell keeps whatever the world has when the structure is placed. */
const VOID = -1
const AIR = 'minecraft:air'
const NAME = /^[a-z0-9_.-]+(?::[a-z0-9_./-]+)?$/i

function stateValue(raw: string): unknown {
  const value = raw.trim()
  if (value === 'true' || value === 'false') return value === 'true'
  if (/^-?\d+$/.test(value)) return Number(value)
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value
}

/** `name[key=value,…]`, a palette name, `air` or `void` (null). Bare names get the `minecraft:` namespace; errors are strings. */
export function parseBlockSpec(
  spec: string,
  palette: ReadonlyMap<string, string>,
  depth = 0
): McStructureBlock | null | string {
  const named = palette.get(spec.trim())
  if (named !== undefined)
    return depth > 4
      ? `Palette entry ${spec} refers to itself.`
      : parseBlockSpec(named, palette, depth + 1)
  const match = /^\s*([^[\]\s]+)\s*(?:\[(.*)\])?\s*$/.exec(spec)
  if (!match)
    return `${JSON.stringify(spec)} is not a block. Use an identifier like minecraft:stone or minecraft:oak_log[pillar_axis=y].`
  const name = match[1]!
  if (name === 'void' || name === 'minecraft:structure_void') {
    if (match[2]) return 'void takes no states.'
    return null
  }
  if (!NAME.test(name)) return `${JSON.stringify(name)} is not a block identifier or palette name.`
  const states: Record<string, unknown> = {}
  for (const entry of match[2]?.split(',').filter(part => part.trim()) ?? []) {
    const separator = entry.indexOf('=')
    if (separator < 1)
      return `State ${JSON.stringify(entry.trim())} in ${spec} must look like key=value.`
    states[entry.slice(0, separator).trim()] = stateValue(entry.slice(separator + 1))
  }
  return {
    name: name.includes(':') ? name : `minecraft:${name}`,
    states,
    version: DEFAULT_BLOCK_VERSION
  }
}

const blockKey = (block: McStructureBlock) =>
  `${block.name}${JSON.stringify(Object.entries(block.states ?? {}).sort(([a], [b]) => a.localeCompare(b)))}`

/** Closest known identifiers by shared name parts or spelling without underscores, for "did you mean" hints. */
function suggestions(name: string, known: ReadonlySet<string>): string[] {
  const bare = (id: string) => id.replace(/^minecraft:/, '')
  const parts = new Set(bare(name).split(/[_:]/).filter(Boolean))
  const compact = bare(name).replace(/[_:]/g, '')
  return [...known]
    .map(candidate => {
      const other = bare(candidate).replace(/[_:]/g, '')
      const spelled = other.includes(compact) || compact.includes(other) ? 2 : 0
      return {
        candidate,
        score:
          spelled +
          bare(candidate)
            .split(/[_:]/)
            .filter(part => parts.has(part)).length
      }
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.candidate.length - b.candidate.length)
    .slice(0, 3)
    .map(entry => entry.candidate)
}

/** Quarter turns and mirrors in builder transforms, which rotate clockwise seen from above. */
const TRANSFORMS: Record<StructureTransform, BuilderTransform[]> = {
  rotate90: ['rotate'],
  rotate180: ['rotate', 'rotate'],
  rotate270: ['rotate', 'rotate', 'rotate'],
  mirror_x: ['mirrorX'],
  mirror_z: ['mirrorZ']
}
/** States a turn or mirror leaves as they are. */
const UNORIENTED_STATES = new Set([
  'upside_down_bit',
  'open_bit',
  'powered_bit',
  'wood_type',
  'color',
  'stone_type',
  'dirt_type',
  'old_log_type',
  'new_log_type',
  'old_leaf_type',
  'new_leaf_type',
  'persistent_bit',
  'update_bit',
  'age'
])

type Box = { min: Cell; max: Cell }

class OperationError extends Error {}

/** Mutates `grid` while recording each cell's original index, so the edit list holds only real changes. */
export function applyStructureOperations(input: {
  grid: StructureGrid
  operations: readonly StructureOperation[]
  palette: ReadonlyMap<string, string>
  known: ReadonlySet<string> | null
}): StructureEditOutcome | string {
  const grid = {
    ...input.grid,
    cells: new Int32Array(input.grid.cells),
    palette: [...input.grid.palette]
  }
  const [sx, sy, sz] = grid.size
  const indexOf = (x: number, y: number, z: number) => (x * sy + y) * sz + z
  const keys = new Map<string, number>()
  grid.palette.forEach((block, index) => {
    if (!keys.has(blockKey(block))) keys.set(blockKey(block), index)
  })
  const original = new Map<number, number>()
  const jigsaws = new Map<number, JigsawConnectorPatch>()

  function paletteIndex(block: McStructureBlock | null): number {
    if (!block) return VOID
    const key = blockKey(block)
    let index = keys.get(key)
    if (index === undefined) {
      index = grid.palette.push(block) - 1
      keys.set(key, index)
    }
    return index
  }
  function resolve(spec: string, where: string): number {
    const block = parseBlockSpec(spec, input.palette)
    if (typeof block === 'string') throw new OperationError(`${where}: ${block}`)
    if (block && input.known && block.name !== AIR && !input.known.has(block.name)) {
      const hints = suggestions(block.name, input.known)
      throw new OperationError(
        `${where}: unknown block ${block.name}.${hints.length ? ` Did you mean ${hints.join(', ')}?` : ''}`
      )
    }
    return paletteIndex(block)
  }
  function inside(cell: Cell) {
    return cell.x >= 0 && cell.y >= 0 && cell.z >= 0 && cell.x < sx && cell.y < sy && cell.z < sz
  }
  function check(cell: Cell, where: string) {
    if (!inside(cell))
      throw new OperationError(
        `${where}: [${cell.x}, ${cell.y}, ${cell.z}] is outside the ${sx}×${sy}×${sz} structure (coordinates run from 0 to size − 1).`
      )
  }
  function box(from: readonly number[], to: readonly number[], where: string): Box {
    const a = { x: from[0]!, y: from[1]!, z: from[2]! },
      b = { x: to[0]!, y: to[1]!, z: to[2]! }
    check(a, where)
    check(b, where)
    return {
      min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
      max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) }
    }
  }
  const whole = (): Box => ({ min: { x: 0, y: 0, z: 0 }, max: { x: sx - 1, y: sy - 1, z: sz - 1 } })
  function volume(target: Box, where: string) {
    const count =
      (target.max.x - target.min.x + 1) *
      (target.max.y - target.min.y + 1) *
      (target.max.z - target.min.z + 1)
    if (count > MAX_OPERATION_CELLS)
      throw new OperationError(`${where}: ${new OperationTooLargeError(count).message}`)
  }
  const touched = new Set<number>()
  function put(cell: Cell, value: number) {
    const index = indexOf(cell.x, cell.y, cell.z)
    touched.add(index)
    if (touched.size > MAX_OPERATION_CELLS)
      throw new OperationError(new OperationTooLargeError(touched.size).message)
    if (!original.has(index)) original.set(index, grid.cells[index]!)
    grid.cells[index] = value
    const jigsaw = jigsaws.get(index)
    if (jigsaw && grid.palette[value]?.name === 'minecraft:jigsaw')
      jigsaws.set(index, { ...jigsaw, facing: undefined, rotation: undefined })
    else jigsaws.delete(index)
  }
  function eachCell(target: Box, visit: (cell: Cell) => void) {
    for (let x = target.min.x; x <= target.max.x; x++)
      for (let y = target.min.y; y <= target.max.y; y++)
        for (let z = target.min.z; z <= target.max.z; z++) visit({ x, y, z })
  }
  function matcher(spec: string, where: string): (index: number) => boolean {
    const block = parseBlockSpec(spec, input.palette)
    if (typeof block === 'string') throw new OperationError(`${where}: ${block}`)
    if (!block) return index => index === VOID
    const states = Object.entries(block.states ?? {})
    return index => {
      const candidate = grid.palette[index]
      if (!candidate) return false
      return (
        candidate.name === block.name &&
        states.every(([key, value]) => candidate.states?.[key] === value)
      )
    }
  }
  const isAir = (index: number) => index === VOID || grid.palette[index]?.name === AIR
  /** Read before writing, so overlapping copies see the source as it was. */
  function snapshot(
    source: Box,
    transforms: readonly BuilderTransform[],
    includeAir: boolean,
    match?: string
  ) {
    const width = source.max.x - source.min.x + 1,
      depth = source.max.z - source.min.z + 1
    const cells: { x: number; y: number; z: number; index: number }[] = []
    const matches = match === undefined ? undefined : matcher(match, 'copy/stack match')
    eachCell(source, cell => {
      const index = grid.cells[indexOf(cell.x, cell.y, cell.z)]!
      if (!includeAir && isAir(index)) return
      if (matches && !matches(index)) return
      cells.push({
        x: cell.x - source.min.x,
        y: cell.y - source.min.y,
        z: cell.z - source.min.z,
        index
      })
    })
    let w = width,
      d = depth
    for (const transform of transforms) {
      for (const cell of cells) {
        const { x, z } = cell
        if (transform === 'rotate') {
          cell.x = d - 1 - z
          cell.z = x
        } else if (transform === 'mirrorX') cell.x = w - 1 - x
        else cell.z = d - 1 - z
        if (cell.index !== VOID) {
          const block = grid.palette[cell.index]!
          if (block.name === 'minecraft:jigsaw')
            throw new OperationError(
              'Transforming jigsaw connector metadata is unsupported. Copy without transform or author connectors explicitly.'
            )
          for (const [key, value] of Object.entries(block.states ?? {})) {
            const valid =
              isOrientedStateValue(key, value) ||
              UNORIENTED_STATES.has(key.replace(/^minecraft:/, ''))
            if (!valid)
              throw new OperationError(
                `Cannot safely transform ${block.name} state ${key}=${String(value)}. Copy without transform instead.`
              )
          }
          cell.index = paletteIndex(transformBuilderBlock(block, transform))
        }
      }
      if (transform === 'rotate') [w, d] = [d, w]
    }
    return cells
  }

  try {
    input.operations.forEach((operation, position) => {
      touched.clear()
      const where = `operations[${position}] (${operation.op})`
      switch (operation.op) {
        case 'set': {
          const value = resolve(operation.block, where)
          if (operation.at.length > MAX_OPERATION_CELLS)
            throw new OperationError(`${where}: at most ${MAX_OPERATION_CELLS} cells per set.`)
          for (const [x, y, z] of operation.at) {
            const cell = { x: x!, y: y!, z: z! }
            check(cell, where)
            put(cell, value)
          }
          return
        }
        case 'fill': {
          const target = box(operation.from, operation.to, where)
          volume(target, where)
          const value = resolve(operation.block, where)
          const mode = operation.mode ?? 'solid'
          if (mode === 'hollow') {
            const air = paletteIndex({ name: AIR, states: {}, version: DEFAULT_BLOCK_VERSION })
            eachCell(target, cell => put(cell, air))
          }
          const kind: ShapeKind = mode === 'walls' ? 'walls' : 'box'
          for (const cell of shapeCells(kind, target, {
            hollow: mode === 'hollow' || mode === 'outline',
            thickness: 1
          }))
            put(cell, value)
          return
        }
        case 'shape': {
          const target = box(operation.from, operation.to, where)
          volume(target, where)
          const value = resolve(operation.block, where)
          for (const cell of shapeCells(operation.shape, target, {
            hollow: operation.hollow === true,
            thickness: 1
          }))
            put(cell, value)
          return
        }
        case 'line': {
          box(operation.from, operation.to, where)
          const value = resolve(operation.block, where)
          for (const cell of lineCells(
            { x: operation.from[0]!, y: operation.from[1]!, z: operation.from[2]! },
            { x: operation.to[0]!, y: operation.to[1]!, z: operation.to[2]! }
          ))
            put(cell, value)
          return
        }
        case 'replace': {
          const target =
            operation.from && operation.to
              ? box(operation.from, operation.to, where)
              : operation.from || operation.to
                ? null
                : whole()
          if (!target)
            throw new OperationError(
              `${where}: pass both from and to, or neither for the whole structure.`
            )
          const matches = matcher(operation.match, where)
          const value = resolve(operation.block, where)
          eachCell(target, cell => {
            if (matches(grid.cells[indexOf(cell.x, cell.y, cell.z)]!)) put(cell, value)
          })
          return
        }
        case 'layer': {
          const key = new Map<string, number>()
          for (const [character, spec] of Object.entries(operation.key))
            key.set(character, resolve(spec, `${where} key ${JSON.stringify(character)}`))
          const x0 = operation.x ?? 0,
            z0 = operation.z ?? 0
          if (operation.y >= sy)
            throw new OperationError(
              `${where}: y ${operation.y} is outside the structure (height ${sy}).`
            )
          operation.rows.forEach((row, offset) => {
            ;[...row].forEach((character, column) => {
              const value = key.get(character)
              if (value === undefined) return
              const cell = { x: x0 + column, y: operation.y, z: z0 + offset }
              check(cell, `${where} row ${offset}, column ${column}`)
              put(cell, value)
            })
          })
          return
        }
        case 'copy': {
          const source = box(operation.from, operation.to, where)
          volume(source, where)
          const cells = snapshot(
            source,
            operation.transform ? TRANSFORMS[operation.transform] : [],
            operation.include_air === true,
            operation.match
          )
          const [ax, ay, az] = operation.at
          for (const cell of cells) {
            const target = { x: ax! + cell.x, y: ay! + cell.y, z: az! + cell.z }
            check(target, where)
            put(target, cell.index)
          }
          return
        }
        case 'stack': {
          const source = box(operation.from, operation.to, where)
          volume(source, where)
          const cells = snapshot(source, [], operation.include_air === true, operation.match)
          const [dx, dy, dz] = operation.offset
          if (!dx && !dy && !dz) throw new OperationError(`${where}: offset must move the copies.`)
          for (let copy = 1; copy <= operation.count; copy++) {
            for (const cell of cells) {
              const target = {
                x: source.min.x + cell.x + dx! * copy,
                y: source.min.y + cell.y + dy! * copy,
                z: source.min.z + cell.z + dz! * copy
              }
              check(target, `${where} copy ${copy}`)
              put(target, cell.index)
            }
          }
          return
        }
        case 'jigsaw': {
          const cell = { x: operation.at[0]!, y: operation.at[1]!, z: operation.at[2]! }
          check(cell, where)
          if (operation.facing !== 'up' && operation.facing !== 'down' && operation.rotation)
            throw new OperationError(`${where}: rotation only applies to up and down connectors.`)
          put(
            cell,
            paletteIndex({
              name: 'minecraft:jigsaw',
              states: {
                facing_direction: facingCode(operation.facing),
                rotation: operation.rotation ?? 0
              },
              version: DEFAULT_BLOCK_VERSION
            })
          )
          jigsaws.set(indexOf(cell.x, cell.y, cell.z), {
            ...jigsaws.get(indexOf(cell.x, cell.y, cell.z)),
            facing: operation.facing,
            rotation: operation.rotation ?? 0,
            ...(operation.name !== undefined ? { name: operation.name } : {}),
            ...(operation.target !== undefined ? { target: operation.target } : {}),
            ...(operation.pool !== undefined ? { targetPool: operation.pool } : {}),
            ...(operation.final_state !== undefined ? { finalState: operation.final_state } : {}),
            ...(operation.joint !== undefined ? { joint: operation.joint } : {}),
            ...(operation.selection_priority !== undefined
              ? { selectionPriority: operation.selection_priority }
              : {}),
            ...(operation.placement_priority !== undefined
              ? { placementPriority: operation.placement_priority }
              : {})
          })
          return
        }
      }
    })
  } catch (error) {
    if (error instanceof OperationError || error instanceof OperationTooLargeError)
      return error.message
    throw error
  }

  const edits: McStructureEdit[] = []
  for (const [index, before] of original) {
    const after = grid.cells[index]!
    const jigsaw = jigsaws.get(index)
    if (after === before && !jigsaw) continue
    const z = index % sz,
      y = Math.floor(index / sz) % sy,
      x = Math.floor(index / (sz * sy))
    const block = after === VOID ? null : grid.palette[after]!
    edits.push({
      x,
      y,
      z,
      paletteIndex: VOID,
      ...(block ? { block: { ...block, states: { ...block.states } } } : {}),
      ...(jigsaw ? { jigsaw } : {})
    })
  }
  input.grid.cells.set(grid.cells)
  input.grid.palette = grid.palette
  return { edits, changed: edits.length }
}
