import { BinaryOp, NodeKind, UnaryOp, type Node, type StaticReference } from './instructions'
import { type MolangEnvironment, type MolangValue } from './types'
import {
  isObject,
  read,
  isDynamicPath,
  resolveReference,
  toNumber,
  truthy,
  readReference,
  readIndex,
  writeSlot
} from './environment'

const maxForEachItems = 1024
const returnTag = Symbol('return')
const breakSignal = Symbol('break')
const continueSignal = Symbol('continue')
type ReturnSignal = { readonly tag: typeof returnTag; readonly value: MolangValue }
export type Flow = MolangValue | ReturnSignal | typeof breakSignal | typeof continueSignal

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

function targetSlot(target: Node): number | undefined {
  return target[0] === NodeKind.Path && isDynamicPath(target[1]) ? target[1].slot : undefined
}

function evaluateChild(node: Node, environment: MolangEnvironment, slots?: Float64Array): Flow {
  return node[0] === NodeKind.Compiled
    ? node[1](environment, slots)
    : evaluate(node, environment, slots)
}

function referenceFor(
  node: Node,
  environment: MolangEnvironment,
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

function call(node: Node, environment: MolangEnvironment, slots?: Float64Array): Flow {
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

export function evaluate(node: Node, environment: MolangEnvironment, slots?: Float64Array): Flow {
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
          return leftNumber / rightNumber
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
      return isValue(index) ? (readIndex(base, index) as MolangValue) : index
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

export function normalizeResult(raw: unknown): MolangValue {
  if (typeof raw === 'number' && Number.isNaN(raw)) return 0
  if (typeof raw === 'boolean') return raw ? 1 : 0
  if (raw === null || raw === undefined) return 0
  return raw as MolangValue
}
