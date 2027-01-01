import { NodeKind, type Node, type Reference } from './instructions'
import { type MolangEnvironment, type MolangValue } from './types'
import {
  MOLANG_HAS_FLAT_KEYS,
  type InternalEnvironment,
  isObject,
  readDynamicPath
} from './environment'

export type ValueEvaluator = (environment: MolangEnvironment, slots?: Float64Array) => MolangValue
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

export function compile2SegmentRead(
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

export function compilePathRead(reference: Reference, raw = false): ValueEvaluator {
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
        : (environment: MolangEnvironment) =>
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

export function compileDirectPathCall(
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
      ? (environment: MolangEnvironment) => {
          if (
            (environment as InternalEnvironment)[MOLANG_HAS_FLAT_KEYS] !== false &&
            Object.prototype.hasOwnProperty.call(environment, flat)
          ) {
            return environment[flat]
          }
          const math = environment.math
          return isObject(math) ? readMathFn(math) : undefined
        }
      : (environment: MolangEnvironment) => {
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
