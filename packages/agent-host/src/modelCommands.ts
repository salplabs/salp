/** Shared admission contract for the deliberately small, non-executing visual command set. */
export type ModelVectorCommand =
  | {
      op: 'bone_vector'
      bone: string
      field: 'pivot' | 'rotation'
      value: [number, number, number]
    }
  | {
      op: 'cube_vector'
      bone: string
      cube: number
      field: 'origin' | 'size' | 'pivot' | 'rotation'
      value: [number, number, number]
    }
  | { op: 'add_bone'; bone: string; parent?: string; pivot?: [number, number, number] }
  | { op: 'reparent_bone'; bone: string; parent: string | null }
  | {
      op: 'add_cube'
      bone: string
      origin: [number, number, number]
      size: [number, number, number]
      uv: [number, number]
    }
  | { op: 'remove_cube' | 'duplicate_cube'; bone: string; cube: number }
  | { op: 'cube_uv'; bone: string; cube: number; value: [number, number] }
  | {
      op: 'face_uv'
      bone: string
      cube: number
      face: 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
      uv: [number, number]
      uv_size: [number, number]
    }
export type AnimationKeyCommand = {
  op: 'set_keyframe'
  bone: string
  channel: 'position' | 'rotation' | 'scale'
  time: number
  value: [number, number, number]
}
export const MAX_VISUAL_SOURCE_BYTES = 240_000
const name = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  not: { enum: ['__proto__', 'constructor', 'prototype'] }
}
const vector = {
  type: 'array',
  minItems: 3,
  maxItems: 3,
  items: { type: 'number', minimum: -1_000_000, maximum: 1_000_000 }
}
const uv = { ...vector, minItems: 2, maxItems: 2 }
const cube = { type: 'integer', minimum: 0, maximum: 4095 }
const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties)
})
export const MODEL_COMMAND_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: 32,
  items: {
    oneOf: [
      {
        ...object({ op: { const: 'add_bone' }, bone: name, parent: name, pivot: vector }),
        required: ['op', 'bone']
      },
      object({
        op: { const: 'reparent_bone' },
        bone: name,
        parent: { anyOf: [name, { type: 'null' }] }
      }),
      object({
        op: { const: 'add_cube' },
        bone: name,
        origin: vector,
        size: { ...vector, items: { type: 'number', minimum: 0, maximum: 1_000_000 } },
        uv
      }),
      object({ op: { enum: ['remove_cube', 'duplicate_cube'] }, bone: name, cube }),
      object({ op: { const: 'cube_uv' }, bone: name, cube, value: uv }),
      object({
        op: { const: 'face_uv' },
        bone: name,
        cube,
        face: { enum: ['north', 'south', 'east', 'west', 'up', 'down'] },
        uv,
        uv_size: uv
      }),
      object({
        op: { const: 'bone_vector' },
        bone: name,
        field: { enum: ['pivot', 'rotation'] },
        value: vector
      }),
      object({
        op: { const: 'cube_vector' },
        bone: name,
        cube: { type: 'integer', minimum: 0, maximum: 4095 },
        field: { enum: ['origin', 'pivot', 'rotation'] },
        value: vector
      }),
      object({
        op: { const: 'cube_vector' },
        bone: name,
        cube: { type: 'integer', minimum: 0, maximum: 4095 },
        field: { const: 'size' },
        value: { ...vector, items: { type: 'number', minimum: 0, maximum: 1_000_000 } }
      })
    ]
  }
}
export const ANIMATION_COMMAND_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: 32,
  items: object({
    op: { const: 'set_keyframe' },
    bone: name,
    channel: { enum: ['position', 'rotation', 'scale'] },
    time: { type: 'number', minimum: 0, maximum: 60, multipleOf: 0.01 },
    value: vector
  })
}
/** Recipe edits on a particle effect, applied through the Particle Studio's own edit functions. */
export type ParticleCommand =
  | { op: 'set'; pointer: string; value: unknown }
  | { op: 'unset'; pointer: string }
  | { op: 'random'; pointer: string; min: number; max: number }
  | { op: 'over_life'; pointer: string; from: number; to: number }
  | { op: 'choose'; choice: 'rate' | 'duration' | 'shape'; option: string }
  | { op: 'add_setting' | 'remove_setting'; setting: string }
  | { op: 'rename_event'; from: string; to: string }

const PARTICLE_POINTER =
  /^\/particle_effect\/(?!.*(?:^|\/)(?:__proto__|constructor|prototype)(?:\/|$)).{1,200}$/
const particlePointer = { type: 'string', pattern: PARTICLE_POINTER.source }
const bounded = { type: 'number', minimum: -1_000_000, maximum: 1_000_000 }
export const PARTICLE_COMMAND_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: 32,
  items: {
    oneOf: [
      object({
        op: { const: 'set' },
        pointer: particlePointer,
        value: { description: 'Any JSON value: a number, Molang string, vector or whole curve.' }
      }),
      object({ op: { const: 'unset' }, pointer: particlePointer }),
      object({ op: { const: 'random' }, pointer: particlePointer, min: bounded, max: bounded }),
      object({ op: { const: 'over_life' }, pointer: particlePointer, from: bounded, to: bounded }),
      object({
        op: { const: 'choose' },
        choice: { enum: ['rate', 'duration', 'shape'] },
        option: name
      }),
      object({ op: { enum: ['add_setting', 'remove_setting'] }, setting: name }),
      object({ op: { const: 'rename_event' }, from: name, to: name })
    ]
  }
}
const PARTICLE_FIELDS: Record<string, readonly string[]> = {
  set: ['pointer', 'value'],
  unset: ['pointer'],
  random: ['pointer', 'min', 'max'],
  over_life: ['pointer', 'from', 'to'],
  choose: ['choice', 'option'],
  add_setting: ['setting'],
  remove_setting: ['setting'],
  rename_event: ['from', 'to']
}
function particleCommandProblem(item: Record<string, unknown>): string | null {
  const fields =
    typeof item.op === 'string' && Object.hasOwn(PARTICLE_FIELDS, item.op)
      ? PARTICLE_FIELDS[item.op]!
      : null
  if (
    !fields ||
    fields.some(key => !Object.hasOwn(item, key)) ||
    Object.keys(item).some(key => key !== 'op' && !fields.includes(key))
  )
    return 'has an unsupported operation or missing or unknown fields.'
  for (const key of fields) {
    const value = item[key]
    if (key === 'value') continue
    if (key === 'pointer') {
      if (typeof value !== 'string' || !PARTICLE_POINTER.test(value))
        return 'needs a JSON pointer below /particle_effect/.'
    } else if (item.op === 'random' || item.op === 'over_life') {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1_000_000)
        return `needs a bounded number for ${key}.`
    } else if (!safeName(value)) return `needs a name for ${key}.`
  }
  if (item.op === 'choose' && !['rate', 'duration', 'shape'].includes(item.choice as string))
    return 'chooses rate, duration or shape.'
  return null
}
const safeName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 128 &&
  !['__proto__', 'constructor', 'prototype'].includes(value)
const numericVector = (value: unknown, length: number): value is number[] =>
  Array.isArray(value) &&
  value.length === length &&
  value.every(
    part => typeof part === 'number' && Number.isFinite(part) && Math.abs(part) <= 1_000_000
  )
/** Validate before loading feature code or reading a project source. No coercion or Molang evaluation. */
export function validateVisualCommands(
  kind: 'model' | 'animation' | 'particle',
  value: unknown
): string | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32)
    return 'commands must contain 1–32 operations.'
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return `commands[${index}] must be an operation object.`
    if (kind === 'particle') {
      const problem = particleCommandProblem(item)
      if (problem) return `commands[${index}] ${problem}`
      continue
    }
    if (kind === 'model' && !['bone_vector', 'cube_vector'].includes(item.op)) {
      const fields: Record<string, string[]> = {
        add_bone: ['op', 'bone', 'parent', 'pivot'],
        reparent_bone: ['op', 'bone', 'parent'],
        add_cube: ['op', 'bone', 'origin', 'size', 'uv'],
        remove_cube: ['op', 'bone', 'cube'],
        duplicate_cube: ['op', 'bone', 'cube'],
        cube_uv: ['op', 'bone', 'cube', 'value'],
        face_uv: ['op', 'bone', 'cube', 'face', 'uv', 'uv_size']
      }
      const keys =
        typeof item.op === 'string' && Object.hasOwn(fields, item.op) ? fields[item.op]! : undefined
      if (
        !keys ||
        !safeName(item.bone) ||
        Object.keys(item).some(key => !keys.includes(key)) ||
        keys.some(
          key =>
            !(item.op === 'add_bone' && ['parent', 'pivot'].includes(key)) &&
            !Object.hasOwn(item, key)
        )
      )
        return `commands[${index}] has missing, unknown or unsafe fields.`
      if (
        'parent' in item &&
        !(item.op === 'reparent_bone' && item.parent === null) &&
        !safeName(item.parent)
      )
        return `commands[${index}].parent must be a safe bone name or null for a root.`
      if ('pivot' in item && !numericVector(item.pivot, 3))
        return `commands[${index}].pivot must contain three bounded numbers.`
      if ('cube' in item && (!Number.isInteger(item.cube) || item.cube < 0 || item.cube > 4095))
        return `commands[${index}].cube must be an index from 0 to 4095.`
      if (
        item.op === 'add_cube' &&
        (!numericVector(item.origin, 3) ||
          !numericVector(item.size, 3) ||
          item.size.some((part: number) => part < 0) ||
          !numericVector(item.uv, 2))
      )
        return `commands[${index}] needs bounded origin, nonnegative size and two-number uv.`
      if (item.op === 'cube_uv' && !numericVector(item.value, 2))
        return `commands[${index}].value must contain two bounded numbers.`
      if (
        item.op === 'face_uv' &&
        (!['north', 'south', 'east', 'west', 'up', 'down'].includes(item.face) ||
          !numericVector(item.uv, 2) ||
          !numericVector(item.uv_size, 2))
      )
        return `commands[${index}] needs a face, uv and uv_size.`
      continue
    }
    const keys =
      kind === 'animation'
        ? ['op', 'bone', 'channel', 'time', 'value']
        : item.op === 'cube_vector'
          ? ['op', 'bone', 'cube', 'field', 'value']
          : ['op', 'bone', 'field', 'value']
    if (
      Object.keys(item).some(key => !keys.includes(key)) ||
      keys.some(key => !Object.hasOwn(item, key)) ||
      !safeName(item.bone)
    )
      return `commands[${index}] has missing, unknown or unsafe fields.`
    if (
      !Array.isArray(item.value) ||
      item.value.length !== 3 ||
      !item.value.every(
        (value: unknown) =>
          typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000
      )
    )
      return `commands[${index}].value must contain three finite bounded numbers.`
    if (kind === 'animation') {
      if (
        item.op !== 'set_keyframe' ||
        !['position', 'rotation', 'scale'].includes(item.channel) ||
        typeof item.time !== 'number' ||
        !Number.isFinite(item.time) ||
        item.time < 0 ||
        item.time > 60 ||
        Math.abs(item.time * 100 - Math.round(item.time * 100)) > 1e-8
      )
        return `commands[${index}] needs a numeric transform keyframe at 0–60 seconds, in 0.01-second steps.`
    } else if (item.op === 'bone_vector') {
      if (!['pivot', 'rotation'].includes(item.field))
        return `commands[${index}] has an unsupported bone field.`
    } else if (item.op === 'cube_vector') {
      if (
        !Number.isInteger(item.cube) ||
        item.cube < 0 ||
        item.cube > 4095 ||
        !['origin', 'size', 'pivot', 'rotation'].includes(item.field) ||
        (item.field === 'size' && item.value.some((value: number) => value < 0))
      )
        return `commands[${index}] has an invalid cube, vector field or negative size.`
    } else return `commands[${index}] has an unsupported operation.`
  }
  return null
}
