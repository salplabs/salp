import { BinaryOp, NodeKind, UnaryOp, type Node } from './instructions'
import { type MolangEnvironment, type MolangValue } from './types'
import {
  isObject,
  writeDynamicPath,
  toNumber,
  truthy,
  read,
  readMember,
  readIndex,
  writeSlot
} from './environment'
import { type Flow, finishResult, evaluate, normalizeResult } from './interpreter'
import {
  type ValueEvaluator,
  compile2SegmentRead,
  compilePathRead,
  compileDirectPathCall
} from './compiledPaths'

type Evaluator = (environment: MolangEnvironment, slots?: Float64Array) => Flow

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

type ValueSetter = (
  environment: MolangEnvironment,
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
        toNumber(left(environment, slots)) / toNumber(right(environment, slots))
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

type CallTargetEvaluator = (environment: MolangEnvironment, slots?: Float64Array) => unknown

function compileValueCallTarget(node: Node): CallTargetEvaluator {
  switch (node[0]) {
    case NodeKind.Member: {
      const base = compileValue(node[1])
      const property = node[2]
      return (environment, slots) => read(base(environment, slots), property)
    }
    case NodeKind.Index: {
      const base = compileValue(node[1])
      const index = compileValue(node[2])
      return (environment, slots) => {
        const container = base(environment, slots)
        const indexValue = index(environment, slots)
        if (!isObject(container)) return undefined
        const key = Array.isArray(container) ? Math.trunc(toNumber(indexValue)) : String(indexValue)
        return read(container, key)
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
            return (environment, slots) => toNumber(left(environment, slots)) / value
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
            return (environment, slots) => value / toNumber(right(environment, slots))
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
      return (environment, slots) =>
        readIndex(base(environment, slots), index(environment, slots)) as MolangValue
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
      return [NodeKind.Index, compileTarget(node[1]), compileFlow(node[2])]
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
export function compileProgram(node: Node, controlFlow: boolean): ValueEvaluator {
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
    const readPath = compile2SegmentRead(node[1].path[0]!, node[1].path[1]!, node[1].flatKey, false)
    return environment => normalizeResult(readPath(environment))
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
