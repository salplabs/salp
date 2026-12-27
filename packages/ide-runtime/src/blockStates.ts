/**
 * Block-state orientation, applied from the table Rust owns
 * (`salp_bedrock_formats::block_state`): Bedrock's facing codes and how each
 * oriented state changes when a structure turns or mirrors. Never extend the
 * table here; change the Rust codec and regenerate `generated/blockStates.json`.
 */
import type { FaceDirection } from '@salpland/protocol'
import table from './generated/blockStates.json'

/** One transform about Y, seen from above: a clockwise quarter turn or a mirror. */
export type BlockTransform = 'rotate' | 'mirrorX' | 'mirrorZ'

type StateValue = string | number
type StateMapping = {
  state: string
  values: StateValue[]
  rotate: number[]
  mirrorX: number[]
  mirrorZ: number[]
  blockSuffix?: string
  requires?: { state: string; values: StateValue[] }
}

const MAPPINGS = table.states as StateMapping[]

/** `facing_direction` values in code order: `FACING_DIRECTIONS[code]`. */
export const FACING_DIRECTIONS = table.facingDirections as readonly FaceDirection[]

/** The Bedrock `facing_direction` code of a direction. */
export function facingCode(direction: FaceDirection): number {
  return FACING_DIRECTIONS.indexOf(direction)
}

const bare = (key: string) => key.replace(/^minecraft:/, '')

function stateOf(states: Readonly<Record<string, unknown>>, state: string): unknown {
  return state in states ? states[state] : states[`minecraft:${state}`]
}

/** Whether the table knows how `value` of a state key transforms. */
export function isOrientedStateValue(key: string, value: unknown): boolean {
  const state = bare(key)
  return MAPPINGS.some(
    mapping => mapping.state === state && mapping.values.includes(value as StateValue)
  )
}

/** `states` of block `name` with oriented states transformed; others stay as authored. */
export function transformBlockStates(
  name: string,
  states: Readonly<Record<string, unknown>>,
  transform: BlockTransform
): Record<string, unknown> {
  const next = { ...states }
  for (const mapping of MAPPINGS) {
    if (mapping.blockSuffix && !name.endsWith(mapping.blockSuffix)) continue
    const condition = mapping.requires
    if (condition && !condition.values.includes(stateOf(states, condition.state) as StateValue))
      continue
    for (const key of [mapping.state, `minecraft:${mapping.state}`]) {
      const index = mapping.values.indexOf(states[key] as StateValue)
      if (index >= 0) next[key] = mapping.values[mapping[transform][index]!]
    }
  }
  return next
}
