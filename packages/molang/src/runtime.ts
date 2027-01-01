import {
  BinaryOp,
  NodeKind,
  UnaryOp,
  type Node,
  type StaticReference,
  type Reference
} from './instructions'
import { mathBuiltins } from './math'
import type { MolangEnvironment, MolangValue } from './types'

/** Optional environment callback for hosts that undo computed writes. */
export const onIndexedWrite = Symbol('onIndexedWrite')

const MOLANG_HAS_FLAT_KEYS = Symbol('molangHasFlatKeys')

type InternalEnvironment = MolangEnvironment & {
  [MOLANG_HAS_FLAT_KEYS]?: boolean
  [onIndexedWrite]?: (object: object, key: string | number, length?: number) => void
}

export function markEnvironmentFlatKeys(environment: MolangEnvironment) {
  const hasFlatKeys = Object.keys(environment).some(key => key.includes('.'))
  if (Object.isExtensible(environment)) {
    Object.defineProperty(environment, MOLANG_HAS_FLAT_KEYS, {
      value: hasFlatKeys,
      configurable: true,
      writable: true,
      enumerable: false
    })
  }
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

const read = (container: unknown, key: string | number): unknown => {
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
  allowFlatPath = true
): StaticReference {
  const first = alias(source[0] ?? '')
  if (allowFlatPath && source.length > 1) {
    const flatKey = [first, ...source.slice(1)].join('.')
    if (Object.prototype.hasOwnProperty.call(environment, flatKey)) {
      return [environment, flatKey]
    }
  }

  let container: unknown = environment
  let key = first
  for (let index = 1; index < source.length; index++) {
    let next = read(container, key)
    if (typeof next === 'function') next = next()
    if (!isObject(next)) {
      next = {}
      write(container, key, next)
    }
    container = next
    key = source[index] ?? ''
  }
  if (!isObject(container)) throw new Error('Invalid Molang path')
  return [container, key]
}

export function createDynamicPath(
  source: readonly string[],
  allowFlatPath = true,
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

const isDynamicPath = (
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

  let container: unknown = environment
  let key = path[0] ?? ''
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

function resolveReference(
  reference: Reference,
  environment: MolangEnvironment,
  create = false
): StaticReference | undefined {
  return isDynamicPath(reference) ? dynamicPathContainer(environment, reference, create) : reference
}

function readDynamicPath(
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

function writeDynamicPath(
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

export function installMathEnvironment(environment: MolangEnvironment) {
  const existing = environment.math
  environment.math = isObject(existing)
    ? { ...mathBuiltins, ...(existing as Record<string, MolangValue>) }
    : { ...mathBuiltins }
}

const returnTag = Symbol('return')
const breakSignal = Symbol('break')
const continueSignal = Symbol('continue')
type ReturnSignal = { readonly tag: typeof returnTag; readonly value: MolangValue }
type Flow = MolangValue | ReturnSignal | typeof breakSignal | typeof continueSignal

const returnValue = (raw: MolangValue): ReturnSignal => ({ tag: returnTag, value: raw })
const isReturn = (flow: Flow): flow is ReturnSignal =>
  typeof flow === 'object' && flow !== null && (flow as ReturnSignal).tag === returnTag
const isValue = (flow: Flow): flow is MolangValue =>
  flow !== breakSignal && flow !== continueSignal && !isReturn(flow)

export function finishResult(flow: unknown): MolangValue {
  if (isReturn(flow as Flow)) return normalizeResult((flow as ReturnSignal).value)
  if (flow === breakSignal || flow === continueSignal) return 0
  return normalizeResult(flow)
}

type EvaluationEnvironment = MolangEnvironment

export function toNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (typeof raw === 'string') {
    const number = Number(raw)
    return Number.isNaN(number) ? 0 : number
  }
  return 0
}

const truthy = (raw: unknown) => toNumber(raw) !== 0
const readRaw = (container: unknown, key: string | number): unknown => {
  if (!isObject(container)) return undefined
  return (container as Record<string | number, unknown>)[key]
}

const readReference = (
  reference: Reference,
  environment: EvaluationEnvironment,
  slots?: Float64Array
) => {
  if (isDynamicPath(reference)) return readDynamicPath(environment, reference, false, slots)
  const resolved = resolveReference(reference, environment)
  if (!resolved) return undefined
  const raw = (resolved[0] as Record<string | number, unknown>)[resolved[1]]
  return typeof raw === 'function' ? raw() : raw
}

const readMember = (container: unknown, key: string | number) => {
  const raw = readRaw(container, key)
  return typeof raw === 'function' ? raw() : raw
}

const DIVIDE_EPSILON = 2 ** -23
const divide = (left: number, right: number) =>
  Math.abs(right) < DIVIDE_EPSILON ? 0 : left / right

const readIndex = (container: unknown, index: unknown, wrap = false) => {
  if (!isObject(container)) return undefined
  if (Array.isArray(container)) {
    const raw = toNumber(index)
    if (wrap) {
      const length = container.length
      if (length === 0) return undefined
      const wrapped = !Number.isFinite(raw) || raw <= 0 ? 0 : Math.trunc(raw) % length
      return readMember(container, wrapped)
    }
    return readMember(container, Math.trunc(raw))
  }
  return readMember(container, String(index))
}

// Match MAX_ARRAY_LENGTH in the Rust evaluator.
const maxArrayLength = 65_536
const maxForEachItems = 1024

const writeSlot = (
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

function targetSlot(target: Node): number | undefined {
  return target[0] === NodeKind.Path && isDynamicPath(target[1]) ? target[1].slot : undefined
}

function evaluateChild(node: Node, environment: EvaluationEnvironment, slots?: Float64Array): Flow {
  return node[0] === NodeKind.Compiled
    ? node[1](environment, slots)
    : evaluate(node, environment, slots)
}

function referenceFor(
  node: Node,
  environment: EvaluationEnvironment,
  slots?: Float64Array,
  create = true
): StaticReference {
  switch (node[0]) {
    case NodeKind.Path:
      return resolveReference(node[1], environment, create) ?? [{}, '']
    case NodeKind.Member: {
      const base = evaluateChild(node[1], environment, slots)
      if (!isValue(base)) throw new Error('Member access cannot use control flow')
      const container = base
      if (!isObject(container)) return [{}, node[2]]
      return [container as Record<string, unknown>, node[2]]
    }
    case NodeKind.Index: {
      const base = evaluateChild(node[1], environment, slots)
      const index = evaluateChild(node[2], environment, slots)
      if (!isValue(base) || !isValue(index)) throw new Error('Index access cannot use control flow')
      let container = base
      if (create && (container === null || container === undefined)) {
        const baseReference = referenceFor(node[1], environment, slots)
        const created: MolangValue[] = []
        writeSlot(baseReference[0], baseReference[1], created)
        container = created
      }
      const key = Array.isArray(container) ? Math.trunc(toNumber(index)) : String(index)
      if (!isObject(container)) return [{}, key]
      return [container as Record<string, unknown>, key]
    }
    default:
      throw new Error('Expression is not assignable')
  }
}

function call(node: Node, environment: EvaluationEnvironment, slots?: Float64Array): Flow {
  const reference = referenceFor(node[1] as Node, environment, slots, false)
  const callable = read(reference[0], reference[1])
  if (typeof callable !== 'function') return undefined

  const args = node[2] as Node[]
  if (args.length === 0) return callable()
  const first = evaluateChild(args[0]!, environment, slots)
  if (!isValue(first)) return first
  if (args.length === 1) return callable(first)
  const second = evaluateChild(args[1]!, environment, slots)
  if (!isValue(second)) return second
  if (args.length === 2) return callable(first, second)
  const third = evaluateChild(args[2]!, environment, slots)
  if (!isValue(third)) return third
  if (args.length === 3) return callable(first, second, third)

  const values = new Array<MolangValue>(args.length)
  values[0] = first
  values[1] = second
  values[2] = third
  for (let index = 3; index < args.length; index++) {
    const result = evaluateChild(args[index]!, environment, slots)
    if (!isValue(result)) return result
    values[index] = result
  }
  return callable(...values)
}

export function evaluate(
  node: Node,
  environment: EvaluationEnvironment,
  slots?: Float64Array
): Flow {
  switch (node[0]) {
    case NodeKind.Compiled:
      return node[1](environment, slots)
    case NodeKind.Number:
    case NodeKind.String:
      return node[1] as MolangValue
    case NodeKind.Void:
      return 0
    case NodeKind.Path:
      return readReference(node[1], environment, slots) as MolangValue
    case NodeKind.Array: {
      const result: MolangValue[] = []
      for (const child of node[1]) {
        const valueResult = evaluateChild(child, environment, slots)
        if (!isValue(valueResult)) return valueResult
        result.push(valueResult)
      }
      return result
    }
    case NodeKind.Unary: {
      const result = evaluateChild(node[2], environment, slots)
      if (!isValue(result)) return result
      return node[1] === UnaryOp.Negate ? -toNumber(result) : truthy(result) ? 0 : 1
    }
    case NodeKind.Binary: {
      const left = evaluateChild(node[2], environment, slots)
      if (!isValue(left)) return left
      if (node[1] === BinaryOp.And && !truthy(left)) return left
      if (node[1] === BinaryOp.Or && truthy(left)) return left
      if (node[1] === BinaryOp.Coalesce && left !== null && left !== undefined) return left
      const right = evaluateChild(node[3], environment, slots)
      if (!isValue(right)) return right
      const leftNumber = toNumber(left)
      const rightNumber = toNumber(right)
      switch (node[1]) {
        case BinaryOp.Add:
          return leftNumber + rightNumber
        case BinaryOp.Subtract:
          return leftNumber - rightNumber
        case BinaryOp.Multiply:
          return leftNumber * rightNumber
        case BinaryOp.Divide:
          return divide(leftNumber, rightNumber)
        case BinaryOp.Equal:
          return left === right ? 1 : 0
        case BinaryOp.NotEqual:
          return left !== right ? 1 : 0
        case BinaryOp.Less:
          return leftNumber < rightNumber ? 1 : 0
        case BinaryOp.LessEqual:
          return leftNumber <= rightNumber ? 1 : 0
        case BinaryOp.Greater:
          return leftNumber > rightNumber ? 1 : 0
        case BinaryOp.GreaterEqual:
          return leftNumber >= rightNumber ? 1 : 0
        case BinaryOp.And:
        case BinaryOp.Or:
        case BinaryOp.Coalesce:
          return right
      }
    }
    case NodeKind.Ternary: {
      const condition = evaluateChild(node[1], environment, slots)
      if (!isValue(condition)) return condition
      return evaluateChild(truthy(condition) ? node[2] : node[3], environment, slots)
    }
    case NodeKind.Assign: {
      const result = evaluateChild(node[2], environment, slots)
      if (!isValue(result)) return result
      const slot = slots && targetSlot(node[1])
      if (slots && slot !== undefined) slots[slot] = toNumber(result)
      const reference = referenceFor(node[1], environment, slots)
      writeSlot(
        reference[0],
        reference[1],
        result,
        node[1][0] === NodeKind.Path ? undefined : environment
      )
      return 0
    }
    case NodeKind.Call:
      return call(node, environment, slots)
    case NodeKind.Redirect: {
      const subject = evaluateChild(node[1], environment, slots)
      if (!isValue(subject)) return subject
      // Only an object can be another entity; the host environment never stands in for it.
      if (!isObject(subject) || Array.isArray(subject)) return 0
      return evaluateChild(node[2], subject as MolangEnvironment)
    }
    case NodeKind.Index: {
      const base = evaluateChild(node[1], environment, slots)
      if (!isValue(base)) return base
      const index = evaluateChild(node[2], environment, slots)
      return isValue(index) ? (readIndex(base, index, node[3]) as MolangValue) : index
    }
    case NodeKind.Member:
      return readReference(
        referenceFor(node, environment, slots),
        environment,
        slots
      ) as MolangValue
    case NodeKind.Block: {
      let result: Flow = 0
      for (const child of node[1]) {
        result = evaluateChild(child, environment, slots)
        if (!isValue(result)) return result
      }
      return result
    }
    case NodeKind.Return: {
      const result = evaluateChild(node[1], environment, slots)
      return isValue(result) ? returnValue(result) : result
    }
    case NodeKind.Break:
      return breakSignal
    case NodeKind.Continue:
      return continueSignal
    case NodeKind.Loop: {
      const count = evaluateChild(node[1], environment, slots)
      if (!isValue(count)) return count
      const amount = toNumber(count)
      if (Number.isNaN(amount)) throw new Error('Invalid loop count')
      if (amount <= 0) return 0
      if (amount > 1024) throw new Error('Loop exceeds 1024 iterations')
      for (let index = 0; index < Math.ceil(amount); index++) {
        const result = evaluateChild(node[2], environment, slots)
        if (isReturn(result)) return result
        if (result === breakSignal) return 0
      }
      return 0
    }
    case NodeKind.ForEach: {
      const array = evaluateChild(node[2], environment, slots)
      if (!isValue(array)) return array
      if (!Array.isArray(array)) return 0
      if (array.length > maxForEachItems) throw new Error('for_each exceeds 1024 items')
      const reference = referenceFor(node[1], environment, slots)
      const slot = slots && targetSlot(node[1])
      for (let index = 0; index < array.length; index++) {
        if (index >= maxForEachItems) throw new Error('for_each exceeds 1024 items')
        const item = array[index]
        if (slots && slot !== undefined) slots[slot] = toNumber(item)
        writeSlot(
          reference[0],
          reference[1],
          item,
          node[1][0] === NodeKind.Path ? undefined : environment
        )
        const result = evaluateChild(node[3], environment, slots)
        if (isReturn(result)) return result
        if (result === breakSignal) return 0
      }
      return 0
    }
  }
}

type Evaluator = (environment: EvaluationEnvironment, slots?: Float64Array) => Flow

// Escape bits are local to the current expression; loops consume break/continue.
const ReturnEffect = 1,
  BreakEffect = 2,
  ContinueEffect = 4,
  LoopEffect = 8
function mergeFlow(nodes: Node[]): number {
  let effects = 0
  for (const node of nodes) effects |= flowEffects(node)
  return effects
}
function flowEffects(node: Node): number {
  const cached = node.effects
  if (cached !== undefined) return cached
  let result = 0
  switch (node[0]) {
    case NodeKind.Return:
      result = ReturnEffect | flowEffects(node[1])
      break
    case NodeKind.Break:
      result = BreakEffect
      break
    case NodeKind.Continue:
      result = ContinueEffect
      break
    case NodeKind.Loop:
      result = LoopEffect | flowEffects(node[1]) | (flowEffects(node[2]) & ReturnEffect)
      break
    case NodeKind.ForEach:
      result =
        LoopEffect |
        flowEffects(node[1]) |
        flowEffects(node[2]) |
        (flowEffects(node[3]) & ReturnEffect)
      break
    case NodeKind.Array:
    case NodeKind.Block:
      result = mergeFlow(node[1])
      break
    case NodeKind.Unary:
      result = flowEffects(node[2])
      break
    case NodeKind.Binary:
      result = flowEffects(node[2]) | flowEffects(node[3])
      break
    case NodeKind.Ternary:
      result = flowEffects(node[1]) | flowEffects(node[2]) | flowEffects(node[3])
      break
    case NodeKind.Assign:
    case NodeKind.Redirect:
    case NodeKind.Index:
      result = flowEffects(node[1]) | flowEffects(node[2])
      break
    case NodeKind.Call:
      result = flowEffects(node[1]) | mergeFlow(node[2])
      break
    case NodeKind.Member:
      result = flowEffects(node[1])
      break
  }
  node.effects = result
  return result
}

function nodeContainsControlFlow(node: Node): boolean {
  return flowEffects(node) !== 0
}

function compileChild(node: Node): Evaluator {
  return nodeContainsControlFlow(node) ? compile(node) : compileValue(node)
}

type ValueEvaluator = (environment: EvaluationEnvironment, slots?: Float64Array) => MolangValue
type ValueSetter = (
  environment: EvaluationEnvironment,
  value: MolangValue,
  slots?: Float64Array
) => void

function compileBinaryValue(
  left: ValueEvaluator,
  right: ValueEvaluator,
  operator: BinaryOp
): ValueEvaluator {
  switch (operator) {
    case BinaryOp.Add:
      return (environment, slots) =>
        toNumber(left(environment, slots)) + toNumber(right(environment, slots))
    case BinaryOp.Subtract:
      return (environment, slots) =>
        toNumber(left(environment, slots)) - toNumber(right(environment, slots))
    case BinaryOp.Multiply:
      return (environment, slots) =>
        toNumber(left(environment, slots)) * toNumber(right(environment, slots))
    case BinaryOp.Divide:
      return (environment, slots) =>
        divide(toNumber(left(environment, slots)), toNumber(right(environment, slots)))
    case BinaryOp.Equal:
      return (environment, slots) =>
        left(environment, slots) === right(environment, slots) ? 1 : 0
    case BinaryOp.NotEqual:
      return (environment, slots) =>
        left(environment, slots) !== right(environment, slots) ? 1 : 0
    case BinaryOp.Less:
      return (environment, slots) =>
        toNumber(left(environment, slots)) < toNumber(right(environment, slots)) ? 1 : 0
    case BinaryOp.LessEqual:
      return (environment, slots) =>
        toNumber(left(environment, slots)) <= toNumber(right(environment, slots)) ? 1 : 0
    case BinaryOp.Greater:
      return (environment, slots) =>
        toNumber(left(environment, slots)) > toNumber(right(environment, slots)) ? 1 : 0
    case BinaryOp.GreaterEqual:
      return (environment, slots) =>
        toNumber(left(environment, slots)) >= toNumber(right(environment, slots)) ? 1 : 0
    case BinaryOp.And:
      return (environment, slots) => {
        const value = left(environment, slots)
        return truthy(value) ? right(environment, slots) : value
      }
    case BinaryOp.Or:
      return (environment, slots) => {
        const value = left(environment, slots)
        return truthy(value) ? value : right(environment, slots)
      }
    case BinaryOp.Coalesce:
      return (environment, slots) => {
        const value = left(environment, slots)
        return value !== null && value !== undefined ? value : right(environment, slots)
      }
  }
}

function compileValueSetter(node: Node, observe = true): ValueSetter {
  switch (node[0]) {
    case NodeKind.Path: {
      const reference = node[1]
      if (Array.isArray(reference)) {
        const [container, key] = reference
        if (!Array.isArray(container) || typeof key !== 'number') {
          return (_environment, value) => {
            ;(container as Record<string | number, unknown>)[key] = value
          }
        }
        return (_environment, value) => writeSlot(container, key, value)
      }
      if (reference.path.length === 2 && !reference.flatKey && reference.path[0] === 'variable') {
        const second = reference.path[1]!
        const slot = reference.slot
        if (slot !== undefined) {
          return (environment, value, slots) => {
            if (slots !== undefined) slots[slot] = toNumber(value)
            let parent = environment.variable
            if (typeof parent === 'function') parent = parent()
            if (!isObject(parent)) {
              parent = {}
              environment.variable = parent as MolangValue
            }
            ;(parent as Record<string, unknown>)[second] = value
          }
        }
        return (environment, value) => {
          let parent = environment.variable
          if (typeof parent === 'function') parent = parent()
          if (!isObject(parent)) {
            parent = {}
            environment.variable = parent as MolangValue
          }
          ;(parent as Record<string, unknown>)[second] = value
        }
      }
      return (environment, value, slots) => writeDynamicPath(environment, reference, value, slots)
    }
    case NodeKind.Member: {
      const base = compileValue(node[1])
      const property = node[2]
      return (environment, value, slots) =>
        writeSlot(base(environment, slots), property, value, observe ? environment : undefined)
    }
    case NodeKind.Index: {
      const base = compileValue(node[1])
      const index = compileValue(node[2])
      const baseSetter = compileValueSetter(node[1], false)
      return (environment, value, slots) => {
        let container = base(environment, slots)
        const indexValue = index(environment, slots)
        if (container === null || container === undefined) {
          const created: MolangValue[] = []
          baseSetter(environment, created, slots)
          container = created
        }
        if (!isObject(container)) return
        const key = Array.isArray(container) ? Math.trunc(toNumber(indexValue)) : String(indexValue)
        writeSlot(container, key, value, observe ? environment : undefined)
      }
    }
    default:
      throw new Error('Expression is not assignable')
  }
}

type CallTargetEvaluator = (environment: EvaluationEnvironment, slots?: Float64Array) => unknown

function compileNested2SegmentRead(first: string, second: string, raw: boolean): ValueEvaluator {
  if (raw) {
    switch (first) {
      case 'variable':
        return environment => {
          const parent = environment.variable
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
      case 'math':
        return environment => {
          const parent = environment.math
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
      case 'query':
        return environment => {
          const parent = environment.query
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
      case 'temp':
        return environment => {
          const parent = environment.temp
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
      case 'context':
        return environment => {
          const parent = environment.context
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
      default:
        return environment => {
          const parent = environment[first]
          const container = typeof parent === 'function' ? parent() : parent
          return isObject(container) ? (container[second] as MolangValue) : undefined
        }
    }
  }
  switch (first) {
    case 'variable':
      return environment => {
        const parent = environment.variable
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
    case 'math':
      return environment => {
        const parent = environment.math
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
    case 'query':
      return environment => {
        const parent = environment.query
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
    case 'temp':
      return environment => {
        const parent = environment.temp
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
    case 'context':
      return environment => {
        const parent = environment.context
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
    default:
      return environment => {
        const parent = environment[first]
        const container = typeof parent === 'function' ? parent() : parent
        const value = isObject(container) ? container[second] : undefined
        return typeof value === 'function' ? value() : (value as MolangValue)
      }
  }
}

function compile2SegmentRead(
  first: string,
  second: string,
  flat: string | undefined,
  raw: boolean
): ValueEvaluator {
  const nested = compileNested2SegmentRead(first, second, raw)
  if (!flat) return nested
  if (raw) {
    return environment => {
      if (
        (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
        Object.prototype.hasOwnProperty.call(environment, flat)
      ) {
        return environment[flat]
      }
      return nested(environment)
    }
  }
  return environment => {
    if (
      (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
      Object.prototype.hasOwnProperty.call(environment, flat)
    ) {
      const value = environment[flat]
      return typeof value === 'function' ? value() : (value as MolangValue)
    }
    return nested(environment)
  }
}

function compilePathRead(reference: Reference, raw = false): ValueEvaluator {
  if (Array.isArray(reference)) {
    const [container, key] = reference
    if (raw) return () => (container as Record<string | number, MolangValue>)[key]
    return () => {
      const value = (container as Record<string | number, unknown>)[key]
      return typeof value === 'function' ? value() : (value as MolangValue)
    }
  }
  if (reference.slot !== undefined) {
    const slot = reference.slot
    const fallback =
      reference.path.length === 2
        ? compile2SegmentRead(reference.path[0]!, reference.path[1]!, reference.flatKey, raw)
        : (environment: EvaluationEnvironment) =>
            readDynamicPath(environment, reference, raw) as MolangValue
    return (environment, slots) => (slots !== undefined ? slots[slot]! : fallback(environment))
  }
  if (reference.path.length === 2) {
    return compile2SegmentRead(reference.path[0]!, reference.path[1]!, reference.flatKey, raw)
  }
  return (environment, slots) => readDynamicPath(environment, reference, raw, slots) as MolangValue
}

function compileMathLookup(key: string): (math: Record<string, unknown>) => unknown {
  switch (key) {
    case 'sin':
      return math => math.sin
    case 'cos':
      return math => math.cos
    case 'round':
      return math => math.round
    case 'floor':
      return math => math.floor
    case 'ceil':
      return math => math.ceil
    case 'abs':
      return math => math.abs
    case 'sqrt':
      return math => math.sqrt
    case 'trunc':
      return math => math.trunc
    case 'clamp':
      return math => math.clamp
    case 'min':
      return math => math.min
    case 'max':
      return math => math.max
    case 'lerp':
      return math => math.lerp
    case 'pow':
      return math => math.pow
    case 'mod':
      return math => math.mod
    case 'random':
      return math => math.random
    default:
      return math => math[key]
  }
}

function compileDirectPathCall(
  reference: Reference,
  arguments_: ValueEvaluator[],
  nodes: Node[]
): ValueEvaluator {
  type HostFunction = (...values: MolangValue[]) => MolangValue
  if (Array.isArray(reference)) {
    const [container, key] = reference as [Record<string | number, unknown>, string | number]
    const [first, second, third] = arguments_
    if (nodes.length === 1 && nodes[0]![0] <= NodeKind.String) {
      const value = nodes[0]![1] as MolangValue
      return () => {
        const fn = container[key]
        return typeof fn === 'function' ? (fn as HostFunction)(value) : undefined
      }
    }
    if (nodes.length === 2 && nodes[1]![0] <= NodeKind.String) {
      const value = nodes[1]![1] as MolangValue
      return (environment, slots) => {
        const fn = container[key]
        return typeof fn === 'function'
          ? (fn as HostFunction)(first!(environment, slots), value)
          : undefined
      }
    }
    if (nodes.length === 3 && nodes[1]![0] <= NodeKind.String && nodes[2]![0] <= NodeKind.String) {
      const secondValue = nodes[1]![1] as MolangValue,
        thirdValue = nodes[2]![1] as MolangValue
      return (environment, slots) => {
        const fn = container[key]
        return typeof fn === 'function'
          ? (fn as HostFunction)(first!(environment, slots), secondValue, thirdValue)
          : undefined
      }
    }
    switch (arguments_.length) {
      case 0:
        return () => {
          const fn = container[key]
          return typeof fn === 'function' ? (fn as HostFunction)() : undefined
        }
      case 1:
        return (environment, slots) => {
          const fn = container[key]
          return typeof fn === 'function'
            ? (fn as HostFunction)(first!(environment, slots))
            : undefined
        }
      case 2:
        return (environment, slots) => {
          const fn = container[key]
          return typeof fn === 'function'
            ? (fn as HostFunction)(first!(environment, slots), second!(environment, slots))
            : undefined
        }
      case 3:
        return (environment, slots) => {
          const fn = container[key]
          return typeof fn === 'function'
            ? (fn as HostFunction)(
                first!(environment, slots),
                second!(environment, slots),
                third!(environment, slots)
              )
            : undefined
        }
    }
  }
  const [first, second, third] = arguments_
  if (!Array.isArray(reference) && reference.path.length === 2 && reference.path[0] === 'math') {
    const key = reference.path[1]!
    const flat = reference.flatKey
    const readMathFn = compileMathLookup(key)
    const getFn = flat
      ? (environment: EvaluationEnvironment) => {
          if (
            (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
            Object.prototype.hasOwnProperty.call(environment, flat)
          ) {
            return environment[flat]
          }
          const math = environment.math
          return isObject(math) ? readMathFn(math) : undefined
        }
      : (environment: EvaluationEnvironment) => {
          const math = environment.math
          return isObject(math) ? readMathFn(math) : undefined
        }
    if (nodes.length === 1 && nodes[0]![0] <= NodeKind.String) {
      const value = nodes[0]![1] as MolangValue
      return environment => {
        const fn = getFn(environment)
        return typeof fn === 'function' ? (fn as HostFunction)(value) : undefined
      }
    }
    if (nodes.length === 2 && nodes[1]![0] <= NodeKind.String) {
      const value = nodes[1]![1] as MolangValue
      return (environment, slots) => {
        const fn = getFn(environment)
        return typeof fn === 'function'
          ? (fn as HostFunction)(first!(environment, slots), value)
          : undefined
      }
    }
    if (nodes.length === 3 && nodes[1]![0] <= NodeKind.String && nodes[2]![0] <= NodeKind.String) {
      const secondValue = nodes[1]![1] as MolangValue,
        thirdValue = nodes[2]![1] as MolangValue
      return (environment, slots) => {
        const fn = getFn(environment)
        return typeof fn === 'function'
          ? (fn as HostFunction)(first!(environment, slots), secondValue, thirdValue)
          : undefined
      }
    }
    switch (arguments_.length) {
      case 0:
        return environment => {
          const fn = getFn(environment)
          return typeof fn === 'function' ? (fn as HostFunction)() : undefined
        }
      case 1:
        return (environment, slots) => {
          const fn = getFn(environment)
          return typeof fn === 'function'
            ? (fn as HostFunction)(first!(environment, slots))
            : undefined
        }
      case 2:
        return (environment, slots) => {
          const fn = getFn(environment)
          return typeof fn === 'function'
            ? (fn as HostFunction)(first!(environment, slots), second!(environment, slots))
            : undefined
        }
      case 3:
        return (environment, slots) => {
          const fn = getFn(environment)
          return typeof fn === 'function'
            ? (fn as HostFunction)(
                first!(environment, slots),
                second!(environment, slots),
                third!(environment, slots)
              )
            : undefined
        }
    }
  }
  const readCallable = compilePathRead(reference, true)
  if (nodes.length === 1 && nodes[0]![0] <= NodeKind.String) {
    const value = nodes[0]![1] as MolangValue
    return (environment, slots) => {
      const fn = readCallable(environment, slots)
      return typeof fn === 'function' ? (fn as HostFunction)(value) : undefined
    }
  }
  if (nodes.length === 2 && nodes[1]![0] <= NodeKind.String) {
    const value = nodes[1]![1] as MolangValue
    return (environment, slots) => {
      const fn = readCallable(environment, slots)
      return typeof fn === 'function'
        ? (fn as HostFunction)(first!(environment, slots), value)
        : undefined
    }
  }
  if (nodes.length === 3 && nodes[1]![0] <= NodeKind.String && nodes[2]![0] <= NodeKind.String) {
    const secondValue = nodes[1]![1] as MolangValue,
      thirdValue = nodes[2]![1] as MolangValue
    return (environment, slots) => {
      const fn = readCallable(environment, slots)
      return typeof fn === 'function'
        ? (fn as HostFunction)(first!(environment, slots), secondValue, thirdValue)
        : undefined
    }
  }
  switch (arguments_.length) {
    case 0:
      return (environment, slots) => {
        const callable = readCallable(environment, slots) as HostFunction | undefined
        return typeof callable === 'function' ? callable() : undefined
      }
    case 1: {
      return (environment, slots) => {
        const callable = readCallable(environment, slots) as HostFunction | undefined
        return typeof callable === 'function' ? callable(first!(environment, slots)) : undefined
      }
    }
    case 2: {
      return (environment, slots) => {
        const callable = readCallable(environment, slots) as HostFunction | undefined
        return typeof callable === 'function'
          ? callable(first!(environment, slots), second!(environment, slots))
          : undefined
      }
    }
    case 3: {
      return (environment, slots) => {
        const callable = readCallable(environment, slots) as HostFunction | undefined
        return typeof callable === 'function'
          ? callable(
              first!(environment, slots),
              second!(environment, slots),
              third!(environment, slots)
            )
          : undefined
      }
    }
    default:
      return (environment, slots) => {
        const callable = readCallable(environment, slots) as HostFunction | undefined
        if (typeof callable !== 'function') return undefined
        const values = new Array<MolangValue>(arguments_.length)
        for (let index = 0; index < arguments_.length; index++) {
          values[index] = arguments_[index]!(environment, slots)
        }
        return callable(...values)
      }
  }
}

function compileValueCallTarget(node: Node): CallTargetEvaluator {
  switch (node[0]) {
    case NodeKind.Member: {
      const base = compileValue(node[1])
      const property = node[2]
      return (environment, slots) => readRaw(base(environment, slots), property)
    }
    case NodeKind.Index: {
      const base = compileValue(node[1])
      const index = compileValue(node[2])
      return (environment, slots) => {
        const container = base(environment, slots)
        const indexValue = index(environment, slots)
        if (!isObject(container)) return undefined
        const key = Array.isArray(container) ? Math.trunc(toNumber(indexValue)) : String(indexValue)
        return readRaw(container, key)
      }
    }
    default:
      return compileValue(node)
  }
}

/** Compile a control-flow-free AST into a value-only evaluator. */
function compileValue(node: Node): ValueEvaluator {
  switch (node[0]) {
    case NodeKind.Compiled:
      return node[1]
    case NodeKind.Number:
    case NodeKind.String: {
      const value = node[1] as MolangValue
      return () => value
    }
    case NodeKind.Void:
      return () => 0
    case NodeKind.Path:
      return compilePathRead(node[1])
    case NodeKind.Array: {
      const children = node[1].map(compileValue)
      return (environment, slots) => {
        const result: MolangValue[] = []
        for (const child of children) result.push(child(environment, slots))
        return result
      }
    }
    case NodeKind.Unary: {
      const child = compileValue(node[2])
      const operator = node[1]
      return (environment, slots) => {
        const value = child(environment, slots)
        return operator === UnaryOp.Negate ? -toNumber(value) : truthy(value) ? 0 : 1
      }
    }
    case NodeKind.Binary: {
      if (node[3][0] === NodeKind.Number) {
        const left = compileValue(node[2])
        const value = node[3][1]
        switch (node[1]) {
          case BinaryOp.Add:
            return (environment, slots) => toNumber(left(environment, slots)) + value
          case BinaryOp.Subtract:
            return (environment, slots) => toNumber(left(environment, slots)) - value
          case BinaryOp.Multiply:
            return (environment, slots) => toNumber(left(environment, slots)) * value
          case BinaryOp.Divide:
            return Math.abs(value) < DIVIDE_EPSILON
              ? (environment, slots) => {
                  left(environment, slots)
                  return 0
                }
              : (environment, slots) => toNumber(left(environment, slots)) / value
          case BinaryOp.Equal:
            return (environment, slots) => (left(environment, slots) === value ? 1 : 0)
          case BinaryOp.NotEqual:
            return (environment, slots) => (left(environment, slots) !== value ? 1 : 0)
          case BinaryOp.Less:
            return (environment, slots) => (toNumber(left(environment, slots)) < value ? 1 : 0)
          case BinaryOp.LessEqual:
            return (environment, slots) => (toNumber(left(environment, slots)) <= value ? 1 : 0)
          case BinaryOp.Greater:
            return (environment, slots) => (toNumber(left(environment, slots)) > value ? 1 : 0)
          case BinaryOp.GreaterEqual:
            return (environment, slots) => (toNumber(left(environment, slots)) >= value ? 1 : 0)
        }
        return compileBinaryValue(left, compileValue(node[3]), node[1])
      }
      if (node[2][0] === NodeKind.Number) {
        const value = node[2][1]
        const right = compileValue(node[3])
        switch (node[1]) {
          case BinaryOp.Add:
            return (environment, slots) => value + toNumber(right(environment, slots))
          case BinaryOp.Subtract:
            return (environment, slots) => value - toNumber(right(environment, slots))
          case BinaryOp.Multiply:
            return (environment, slots) => value * toNumber(right(environment, slots))
          case BinaryOp.Divide:
            return (environment, slots) => divide(value, toNumber(right(environment, slots)))
          case BinaryOp.Equal:
            return (environment, slots) => (value === right(environment, slots) ? 1 : 0)
          case BinaryOp.NotEqual:
            return (environment, slots) => (value !== right(environment, slots) ? 1 : 0)
          case BinaryOp.Less:
            return (environment, slots) => (value < toNumber(right(environment, slots)) ? 1 : 0)
          case BinaryOp.LessEqual:
            return (environment, slots) => (value <= toNumber(right(environment, slots)) ? 1 : 0)
          case BinaryOp.Greater:
            return (environment, slots) => (value > toNumber(right(environment, slots)) ? 1 : 0)
          case BinaryOp.GreaterEqual:
            return (environment, slots) => (value >= toNumber(right(environment, slots)) ? 1 : 0)
        }
        return compileBinaryValue(compileValue(node[2]), right, node[1])
      }
      return compileBinaryValue(compileValue(node[2]), compileValue(node[3]), node[1])
    }
    case NodeKind.Ternary: {
      const condition = compileValue(node[1])
      const yes = compileValue(node[2])
      const no = compileValue(node[3])
      return (environment, slots) =>
        truthy(condition(environment, slots)) ? yes(environment, slots) : no(environment, slots)
    }
    case NodeKind.Assign: {
      const target = compileValueSetter(node[1])
      const right = compileValue(node[2])
      return (environment, slots) => {
        target(environment, right(environment, slots), slots)
        return 0
      }
    }
    case NodeKind.Call: {
      const arguments_ = (node[2] as Node[]).map(compileValue)
      if (node[1][0] === NodeKind.Path) {
        return compileDirectPathCall(node[1][1], arguments_, node[2])
      }
      const target = compileValueCallTarget(node[1])
      switch (arguments_.length) {
        case 0:
          return (environment, slots) => {
            const callable = target(environment, slots)
            return typeof callable === 'function' ? callable() : undefined
          }
        case 1: {
          const first = arguments_[0]!
          return (environment, slots) => {
            const callable = target(environment, slots)
            return typeof callable === 'function' ? callable(first(environment, slots)) : undefined
          }
        }
        case 2: {
          const first = arguments_[0]!
          const second = arguments_[1]!
          return (environment, slots) => {
            const callable = target(environment, slots)
            return typeof callable === 'function'
              ? callable(first(environment, slots), second(environment, slots))
              : undefined
          }
        }
        case 3: {
          const first = arguments_[0]!
          const second = arguments_[1]!
          const third = arguments_[2]!
          return (environment, slots) => {
            const callable = target(environment, slots)
            return typeof callable === 'function'
              ? callable(
                  first(environment, slots),
                  second(environment, slots),
                  third(environment, slots)
                )
              : undefined
          }
        }
        default:
          return (environment, slots) => {
            const callable = target(environment, slots)
            if (typeof callable !== 'function') return undefined
            const values = new Array<MolangValue>(arguments_.length)
            for (let index = 0; index < arguments_.length; index++) {
              values[index] = arguments_[index]!(environment, slots)
            }
            return callable(...values)
          }
      }
    }
    case NodeKind.Member: {
      const base = compileValue(node[1])
      const property = node[2]
      return (environment, slots) => readMember(base(environment, slots), property) as MolangValue
    }
    case NodeKind.Index: {
      const base = compileValue(node[1])
      const index = compileValue(node[2])
      const wrap = node[3]
      return (environment, slots) =>
        readIndex(base(environment, slots), index(environment, slots), wrap) as MolangValue
    }
    case NodeKind.Redirect: {
      const subject = compileValue(node[1])
      const expression = compileValue(node[2])
      return (environment, slots) => {
        const value = subject(environment, slots)
        return isObject(value) && !Array.isArray(value) ? expression(value as MolangEnvironment) : 0
      }
    }
    case NodeKind.Block: {
      const children = node[1].map(compileValue)
      return (environment, slots) => {
        let result: MolangValue = 0
        for (const child of children) result = child(environment, slots)
        return result
      }
    }
    case NodeKind.Return:
    case NodeKind.Break:
    case NodeKind.Continue:
    case NodeKind.Loop:
    case NodeKind.ForEach:
      throw new Error('Control flow reached the no-flow compiler')
  }
}

/** Compile a tuple AST into a cached evaluator without exposing that AST. */
function compileTarget(node: Node): Node {
  switch (node[0]) {
    case NodeKind.Path:
      return node
    case NodeKind.Member:
      return [NodeKind.Member, compileFlow(node[1]), node[2]]
    case NodeKind.Index:
      return node[3]
        ? [NodeKind.Index, compileTarget(node[1]), compileFlow(node[2]), true]
        : [NodeKind.Index, compileTarget(node[1]), compileFlow(node[2])]
    default:
      return compileFlow(node)
  }
}

/** Compile expression subtrees and let the interpreter own control flow. */
function compileFlow(node: Node): Node {
  if (!nodeContainsControlFlow(node)) return [NodeKind.Compiled, compileValue(node)]
  switch (node[0]) {
    case NodeKind.Array:
      return [NodeKind.Array, node[1].map(compileFlow)]
    case NodeKind.Block:
      return [NodeKind.Block, node[1].map(compileFlow)]
    case NodeKind.Unary:
      return [node[0], node[1], compileFlow(node[2])]
    case NodeKind.Binary:
      return [node[0], node[1], compileFlow(node[2]), compileFlow(node[3])]
    case NodeKind.Redirect:
      return [node[0], compileFlow(node[1]), compileFlow(node[2])]
    case NodeKind.Ternary:
      return [node[0], compileFlow(node[1]), compileFlow(node[2]), compileFlow(node[3])]
    case NodeKind.Assign:
      return [node[0], compileTarget(node[1]), compileFlow(node[2])]
    case NodeKind.Call:
      return [node[0], compileTarget(node[1]), node[2].map(compileFlow)]
    case NodeKind.Member:
    case NodeKind.Index:
      return compileTarget(node)
    case NodeKind.Return:
      return [node[0], compileFlow(node[1])]
    case NodeKind.Loop:
      return [node[0], compileFlow(node[1]), compileFlow(node[2])]
    case NodeKind.ForEach:
      return [node[0], compileTarget(node[1]), compileFlow(node[2]), compileFlow(node[3])]
    default:
      return node
  }
}

/** Reuse the interpreter for control flow around compiled expression subtrees. */
function compile(node: Node): Evaluator {
  const program = compileFlow(node)
  return (environment, slots) => evaluate(program, environment, slots)
}

export function normalizeResult(raw: unknown): MolangValue {
  if (typeof raw === 'number' && Number.isNaN(raw)) return 0
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (raw === null || raw === undefined) return 0
  return raw as MolangValue
}

function isAlwaysNumericNode(node: Node): boolean {
  return (
    node[0] === NodeKind.Unary ||
    (node[0] === NodeKind.Binary &&
      node[1] !== BinaryOp.And &&
      node[1] !== BinaryOp.Or &&
      node[1] !== BinaryOp.Coalesce)
  )
}

/** Link one program result, specializing the ordinary trailing-return form. */
export function compileProgram(
  node: Node,
  controlFlow = nodeContainsControlFlow(node)
): ValueEvaluator {
  if (node[0] === NodeKind.Path && Array.isArray(node[1])) {
    const [container, key] = node[1]
    return () => {
      const value = (container as Record<string | number, unknown>)[key]
      return normalizeResult(typeof value === 'function' ? value() : value)
    }
  }
  if (node[0] === NodeKind.Path && !Array.isArray(node[1]) && node[1].slot !== undefined) {
    const slot = node[1].slot
    const fallback = compilePathRead(node[1])
    return (environment, slots) => {
      if (slots !== undefined) {
        const value = slots[slot]!
        return value === value ? value : 0
      }
      return normalizeResult(fallback(environment))
    }
  }
  if (node[0] === NodeKind.Path && !Array.isArray(node[1]) && node[1].path.length === 2) {
    const read = compile2SegmentRead(node[1].path[0]!, node[1].path[1]!, node[1].flatKey, false)
    return environment => normalizeResult(read(environment))
  }
  if (node[0] <= NodeKind.String) {
    const value = normalizeResult(node[1])
    return () => value
  }
  if (node[0] === NodeKind.Assign && flowEffects(node) === 0) {
    const value = compileValue(node[2])
    if (node[1][0] === NodeKind.Path && Array.isArray(node[1][1])) {
      const [container, key] = node[1][1]
      if (!Array.isArray(container) || typeof key !== 'number') {
        return (environment, slots) => {
          ;(container as Record<string | number, unknown>)[key] = value(environment, slots)
          return 0
        }
      }
    }
    const target = compileValueSetter(node[1])
    return (environment, slots) => {
      target(environment, value(environment, slots), slots)
      return 0
    }
  }
  let values: Node[] | undefined
  if (node[0] === NodeKind.Return && flowEffects(node[1]) === 0) values = [node[1]]
  if (node[0] === NodeKind.Block) {
    const last = node[1].at(-1)
    if (
      last?.[0] === NodeKind.Return &&
      flowEffects(last[1]) === 0 &&
      node[1].slice(0, -1).every(child => (flowEffects(child) & 7) === 0)
    ) {
      values = [...node[1].slice(0, -1), last[1]]
    }
  }
  if (values) {
    const children = values.map(compileChild),
      last = children.pop()!
    return (environment, slots) => {
      for (const child of children) child(environment, slots)
      return normalizeResult(last(environment, slots))
    }
  }
  if (controlFlow) {
    const run = compile(node)
    return (environment, slots) => finishResult(run(environment, slots))
  }
  const run = compileValue(node)
  if (isAlwaysNumericNode(node)) {
    return (environment, slots) => {
      const value = run(environment, slots) as number
      return value === value ? value : 0
    }
  }
  return (environment, slots) => normalizeResult(run(environment, slots))
}
