import { type StaticReference, type Reference } from './instructions'
import { mathBuiltins } from './math'
import { type MolangEnvironment, type MolangValue } from './types'

/** Optional environment callback for hosts that undo computed writes. */
export const onIndexedWrite = Symbol('onIndexedWrite')

export const MOLANG_HAS_FLAT_KEYS = Symbol('molangHasFlatKeys')

export type InternalEnvironment = MolangEnvironment & {
  [MOLANG_HAS_FLAT_KEYS]?: boolean
  [onIndexedWrite]?: (object: object, key: string | number, length?: number) => void
}

const preparedProgramEnvironments = new WeakSet<object>()

export function prepareProgramEnvironment(environment: MolangEnvironment) {
  if (preparedProgramEnvironments.has(environment)) return
  const hasFlatKeys = Object.keys(environment).some(key => key.includes('.'))
  if (Object.isExtensible(environment)) {
    Object.defineProperty(environment, MOLANG_HAS_FLAT_KEYS, {
      value: hasFlatKeys,
      configurable: true,
      writable: true,
      enumerable: false
    })
  }
  const existing = environment.math
  environment.math = isObject(existing)
    ? { ...mathBuiltins, ...(existing as Record<string, MolangValue>) }
    : { ...mathBuiltins }
  preparedProgramEnvironments.add(environment)
}

const alias = (name: string) => {
  switch (name) {
    case 'v':
      return 'variable'
    case 'q':
      return 'query'
    case 't':
      return 'temp'
    case 'c':
      return 'context'
    default:
      return name
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

export const read = (container: unknown, key: string | number): unknown => {
  if (!isObject(container)) return undefined
  return (container as Record<string, unknown>)[key]
}

const write = (container: unknown, key: string | number, value: unknown) => {
  if (!isObject(container)) throw new Error('Cannot assign to a non-object value')
  ;(container as Record<string, unknown>)[key] = value
}

/** Resolve a property path once during parsing; evaluation then uses two direct slots. */
export function resolvePath(
  environment: MolangEnvironment,
  source: string[],
  allowFlatPath: boolean
): StaticReference {
  const first = alias(source[0] ?? '')
  if (allowFlatPath && source.length > 1) {
    const flatKey = [first, ...source.slice(1)].join('.')
    if (Object.prototype.hasOwnProperty.call(environment, flatKey)) {
      return [environment, flatKey]
    }
  }

  const reference = nestedReference(environment, source, first, true)
  if (!reference) throw new Error('Invalid Molang path')
  return reference
}

export function createDynamicPath(
  source: readonly string[],
  allowFlatPath: boolean,
  slots?: Readonly<Record<string, number>>
): Reference {
  const path = source.slice()
  if (path.length) path[0] = alias(path[0]!)
  const canonicalKey = path.length > 1 ? path.join('.') : undefined
  const slot =
    slots !== undefined &&
    canonicalKey !== undefined &&
    Object.prototype.hasOwnProperty.call(slots, canonicalKey)
      ? slots[canonicalKey]
      : undefined
  return {
    kind: 'dynamic-path',
    path,
    allowFlatPath,
    flatKey: allowFlatPath ? canonicalKey : undefined,
    slot
  }
}

export const isDynamicPath = (
  reference: Reference
): reference is Extract<Reference, { kind: 'dynamic-path' }> => !Array.isArray(reference)

function dynamicPathContainer(
  environment: MolangEnvironment,
  reference: Extract<Reference, { kind: 'dynamic-path' }>,
  create: boolean
): StaticReference | undefined {
  const path = reference.path
  if (path.length === 0) return undefined
  if (
    reference.allowFlatPath &&
    reference.flatKey &&
    Object.prototype.hasOwnProperty.call(environment, reference.flatKey)
  ) {
    return [environment, reference.flatKey]
  }

  return nestedReference(environment, path, path[0]!, create)
}

function nestedReference(
  environment: MolangEnvironment,
  path: readonly string[],
  first: string,
  create: boolean
): StaticReference | undefined {
  let container: unknown = environment
  let key = first
  for (let index = 1; index < path.length; index++) {
    let next = read(container, key)
    if (typeof next === 'function') next = next()
    if (!isObject(next)) {
      if (!create) return undefined
      next = {}
      write(container, key, next)
    }
    container = next
    key = path[index] ?? ''
  }
  return isObject(container) ? [container as Record<string, unknown>, key] : undefined
}

export function resolveReference(
  reference: Reference,
  environment: MolangEnvironment,
  create = false
): StaticReference | undefined {
  return isDynamicPath(reference) ? dynamicPathContainer(environment, reference, create) : reference
}

export function readDynamicPath(
  environment: MolangEnvironment,
  reference: Extract<Reference, { kind: 'dynamic-path' }>,
  raw = false,
  slots?: Float64Array
): unknown {
  if (reference.slot !== undefined && slots !== undefined) {
    return slots[reference.slot]
  }
  const path = reference.path
  if (path.length === 0) return undefined
  if (
    reference.allowFlatPath &&
    reference.flatKey &&
    (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
    Object.prototype.hasOwnProperty.call(environment, reference.flatKey)
  ) {
    const value = environment[reference.flatKey]
    return raw || typeof value !== 'function' ? value : value()
  }
  let container: unknown = environment
  for (let index = 0; index < path.length; index++) {
    const value = read(container, path[index] ?? '')
    if (index === path.length - 1) return raw || typeof value !== 'function' ? value : value()
    container = typeof value === 'function' ? value() : value
    if (!isObject(container)) return undefined
  }
  return undefined
}

export function writeDynamicPath(
  environment: MolangEnvironment,
  reference: Extract<Reference, { kind: 'dynamic-path' }>,
  value: MolangValue,
  slots?: Float64Array
) {
  if (reference.slot !== undefined && slots !== undefined) {
    slots[reference.slot] = toNumber(value)
  }
  const path = reference.path
  if (path.length === 0) return
  if (
    reference.allowFlatPath &&
    reference.flatKey &&
    (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
    Object.prototype.hasOwnProperty.call(environment, reference.flatKey)
  ) {
    writeSlot(environment, reference.flatKey, value)
    return
  }
  let container: unknown = environment
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index] ?? ''
    let next = read(container, key)
    if (typeof next === 'function') next = next()
    if (!isObject(next)) {
      next = {}
      write(container, key, next)
    }
    container = next
  }
  writeSlot(container, path[path.length - 1] ?? '', value)
}

export function toNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (typeof raw === 'string') {
    const number = Number(raw)
    return Number.isNaN(number) ? 0 : number
  }
  return 0
}

export const truthy = (raw: unknown) => toNumber(raw) !== 0
export const readReference = (
  reference: Reference,
  environment: MolangEnvironment,
  slots?: Float64Array
) => {
  if (isDynamicPath(reference)) return readDynamicPath(environment, reference, false, slots)
  return readMember(reference[0], reference[1])
}

export const readMember = (container: unknown, key: string | number) => {
  const raw = read(container, key)
  return typeof raw === 'function' ? raw() : raw
}

export const readIndex = (container: unknown, index: unknown) => {
  if (!isObject(container)) return undefined
  const key = Array.isArray(container) ? Math.trunc(toNumber(index)) : String(index)
  return readMember(container, key)
}

// Match MAX_ARRAY_LENGTH in the Rust evaluator.
const maxArrayLength = 65_536

export const writeSlot = (
  container: unknown,
  key: string | number,
  value: MolangValue,
  observer?: InternalEnvironment
) => {
  if (!isObject(container)) return
  const length = observer && Array.isArray(container) ? container.length : undefined
  if (Array.isArray(container) && typeof key === 'number') {
    if (key < 0 || !Number.isFinite(key)) throw new Error('Invalid array index')
    if (container.length <= key) {
      if (key >= maxArrayLength) throw new Error('Invalid array index')
      while (container.length <= key) container.push(null)
    }
  }
  write(container, key, value)
  observer?.[onIndexedWrite]?.(container, key, length)
}
