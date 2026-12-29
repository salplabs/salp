import { editBlendCurve, validBlendCurve, type TimedChange } from './timedEntries'
import { fieldLiteral, putJsoncValue } from './jsoncEdits'
/**
 * Animation controllers as graphs: states as nodes, transitions as edges in
 * the order the game tries them. Edits rewrite the controller file's JSONC
 * in place, keeping comments and formatting, and return null when the
 * source no longer has the shape the edit expects.
 *
 * Only `states`, `initial_state`, `transitions`, `animations`, `on_entry`,
 * `on_exit` and `blend_transition` are read, so a behavior-pack controller
 * (commands and events in its scripts) reads the same way.
 */
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  hasJsoncValue,
  moveJsoncItem,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue,
  lastPointerSegmentOf,
  parentPointerOf
} from '@salpland/json-source'

type ControllerTransition = { target: string; condition: string }
type ControllerStateAnimation = { name: string; weight: string | null; grouped?: boolean }

export type ControllerState = {
  name: string
  animations: ControllerStateAnimation[]
  transitions: ControllerTransition[]
  onEntry: string[]
  onExit: string[]
  /** `blend_transition`: seconds, a curve object, or null. */
  blend: number | Record<string, number> | null
}

export type ControllerGraph = { id: string; initial: string; states: ControllerState[] }

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : ''

function scripts(value: unknown): string[] {
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
    (line): line is string => typeof line === 'string'
  )
}

export function readControllerGraph(id: string, controller: unknown): ControllerGraph {
  const source = isObject(controller) ? controller : {}
  const states = isObject(source.states) ? source.states : {}
  const names = Object.keys(states)
  const initial =
    typeof source.initial_state === 'string'
      ? source.initial_state
      : names.includes('default')
        ? 'default'
        : (names[0] ?? 'default')
  return {
    id,
    initial,
    states: names.map(name => {
      const state = isObject(states[name]) ? (states[name] as Json) : {}
      const animations: ControllerStateAnimation[] = []
      for (const entry of Array.isArray(state.animations) ? state.animations : [])
        if (typeof entry === 'string') animations.push({ name: entry, weight: null })
        else if (isObject(entry))
          for (const [index, [animation, weight]] of Object.entries(entry).entries())
            animations.push({
              name: animation,
              weight: text(weight),
              ...(index ? { grouped: true } : {})
            })
      const transitions: ControllerTransition[] = []
      for (const entry of Array.isArray(state.transitions) ? state.transitions : [])
        if (isObject(entry))
          for (const [target, condition] of Object.entries(entry))
            transitions.push({ target, condition: text(condition) })
      const blend = state.blend_transition
      return {
        name,
        animations,
        transitions,
        onEntry: scripts(state.on_entry),
        onExit: scripts(state.on_exit),
        blend:
          typeof blend === 'number'
            ? blend
            : isObject(blend)
              ? (Object.fromEntries(
                  Object.entries(blend).filter(([, value]) => typeof value === 'number')
                ) as Record<string, number>)
              : null
      }
    })
  }
}

/** Never offer lossy edits when a row would be silently omitted or flattened. */
export function controllerProblem(value: unknown): string | null {
  if (!isObject(value) || !isObject(value.states))
    return 'Expected a controller with a states object.'
  if (value.initial_state !== undefined && typeof value.initial_state !== 'string')
    return 'Expected a state name in initial_state.'
  const scalar = (item: unknown) =>
    typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
  for (const [name, state] of Object.entries(value.states)) {
    if (!name.trim() || !isObject(state)) return 'Expected named state objects.'
    if (isObject(state.blend_transition) && !validBlendCurve(state.blend_transition))
      return 'Check blend_transition in state ' + name + '.'
    for (const key of ['animations', 'transitions']) {
      const list = state[key]
      if (list === undefined) continue
      if (
        !Array.isArray(list) ||
        !list.every(
          item =>
            (key === 'animations' && typeof item === 'string') ||
            (isObject(item) && Object.keys(item).length > 0 && Object.values(item).every(scalar))
        )
      )
        return 'Check ' + key + ' in state ' + name + '.'
    }
    for (const key of ['on_entry', 'on_exit']) {
      const lines = state[key]
      if (
        lines !== undefined &&
        typeof lines !== 'string' &&
        !(Array.isArray(lines) && lines.every(line => typeof line === 'string'))
      )
        return 'Check ' + key + ' in state ' + name + '.'
    }
  }
  return null
}

export type StatePosition = { x: number; y: number }

/**
 * Positions for every state: saved ones kept, the rest laid out in columns
 * by how many transitions they are from the initial state (unreachable
 * states in a last column), one below the other in file order.
 */
export function layoutControllerGraph(
  graph: ControllerGraph,
  saved: Readonly<Record<string, StatePosition>>,
  size: { column: number; gap: number; height(state: ControllerState): number }
): Record<string, StatePosition> {
  const depth = new Map<string, number>([[graph.initial, 0]])
  const byName = new Map(graph.states.map(state => [state.name, state]))
  let last = 1
  // A map can grow while it is read, so this visits what it finds.
  for (const [name, column] of depth)
    for (const { target } of byName.get(name)?.transitions ?? [])
      if (byName.has(target) && !depth.has(target)) {
        depth.set(target, column + 1)
        last = column + 2
      }
  const bottoms = new Map<number, number>()
  const positions: Record<string, StatePosition> = Object.create(null)
  for (const state of graph.states) {
    const column = depth.get(state.name) ?? last
    const y = bottoms.get(column) ?? 0
    bottoms.set(column, y + size.height(state) + size.gap)
    positions[state.name] = Object.hasOwn(saved, state.name)
      ? saved[state.name]!
      : { x: column * size.column, y }
  }
  return positions
}

const controllerPointer = (root: string, id: string) => childPointer(childPointer('', root), id)
const statePointer = (root: string, id: string, state: string) =>
  childPointer(childPointer(controllerPointer(root, id), 'states'), state)

/** Edits of one controller in a file whose controllers live under `root` (`animation_controllers`). */
export function controllerEdits(root: string, id: string) {
  const controller = controllerPointer(root, id)
  const states = childPointer(controller, 'states')
  const state = (name: string) => statePointer(root, id, name)
  const read = (source: string) => readControllerGraph(id, jsoncNodeValue(source, controller))
  const initial = childPointer(controller, 'initial_state')
  // JSONC lookups select the last duplicate. Refuse an ambiguous edit
  // if removing that occurrence exposes another initial reference.
  function withoutInitial(source: string) {
    const next = removeJsoncNode(source, initial)
    return next && !hasJsoncValue(next, initial) ? next : null
  }
  function setInitialState(source: string, name: string): string | null {
    return jsoncNodeValue(source, initial) === undefined
      ? appendJsoncObjectProperty(source, controller, 'initial_state', name)
      : replaceJsoncValue(source, initial, name)
  }
  const transitions = (source: string, name: string) =>
    jsoncNodeValue(source, childPointer(state(name), 'transitions'))
  /** The transition entries of a state, by index into its flattened transitions. */
  const transitionPointer = (source: string, name: string, index: number) => {
    const list = transitions(source, name)
    if (!Array.isArray(list)) return null
    let seen = 0
    for (const [item, entry] of list.entries()) {
      const keys = isObject(entry) ? Object.keys(entry) : []
      if (index < seen + keys.length)
        return {
          item: childPointer(childPointer(state(name), 'transitions'), item),
          key: keys[index - seen]!,
          single: keys.length === 1,
          neighbor: (delta: -1 | 1) => list[item + delta]
        }
      seen += keys.length
    }
    return null
  }

  return {
    read,
    problem: (source: string) => controllerProblem(jsoncNodeValue(source, controller)),
    // Graph labels collapse boolean, number and string conditions to the same text.
    sameTransitions(before: string, after: string, name: string) {
      return JSON.stringify(transitions(before, name)) === JSON.stringify(transitions(after, name))
    },

    addState(source: string, name: string): string | null {
      if (!name.trim() || read(source).states.some(entry => entry.name === name)) return null
      if (jsoncNodeValue(source, states) === undefined)
        return appendJsoncObjectProperty(source, controller, 'states', { [name]: {} })
      return appendJsoncObjectProperty(source, states, name, {})
    },

    /** Rename a state and every transition to it, and `initial_state` when it names it. */
    renameState(source: string, from: string, requested: string): string | null {
      const to = requested.trim()
      const graph = read(source)
      if (!to || from === to || graph.states.some(entry => entry.name === to)) return null
      let next: string | null = renameJsoncProperty(source, state(from), to)
      if (!next || hasJsoncValue(next, state(from))) return null
      for (const entry of graph.states) {
        const name = entry.name === from ? to : entry.name
        entry.transitions.forEach((transition, index) => {
          if (!next || transition.target !== from) return
          const located = transitionPointer(next, name, index)
          if (located) next = renameJsoncProperty(next, childPointer(located.item, located.key), to)
        })
      }
      // A rename to or from "default" may change the implicit start.
      const start = graph.initial === from ? to : graph.initial
      if (!next || read(next).initial === start) return next
      const explicit = jsoncNodeValue(source, initial)
      if (explicit !== undefined && (explicit !== from || !withoutInitial(next))) return null
      return setInitialState(next, start)
    },

    /** Remove a state and every transition to it. */
    removeState(source: string, name: string): string | null {
      const graph = read(source)
      let next: string | null = removeJsoncNode(source, state(name))
      if (!next || hasJsoncValue(next, state(name))) return null
      for (const entry of graph.states) {
        if (entry.name === name) continue
        for (let index = entry.transitions.length - 1; index >= 0; index--) {
          if (!next || entry.transitions[index]!.target !== name) continue
          const located = transitionPointer(next, entry.name, index)
          if (!located) continue
          next = located.single
            ? removeJsoncNode(next, located.item)
            : removeJsoncNode(next, childPointer(located.item, located.key))
        }
      }
      return next && jsoncNodeValue(next, initial) === name ? withoutInitial(next) : next
    },

    addTransition(source: string, from: string, to: string, condition = 'true'): string | null {
      const graph = read(source)
      if (
        !graph.states.some(entry => entry.name === from) ||
        !graph.states.some(entry => entry.name === to)
      )
        return null
      const list = childPointer(state(from), 'transitions')
      if (jsoncNodeValue(source, list) === undefined)
        return appendJsoncObjectProperty(source, state(from), 'transitions', [{ [to]: condition }])
      return appendJsoncArrayItem(source, list, { [to]: condition })
    },

    setTransitionCondition(
      source: string,
      from: string,
      index: number,
      condition: string
    ): string | null {
      const located = transitionPointer(source, from, index)
      return located
        ? replaceJsoncValue(source, childPointer(located.item, located.key), condition)
        : null
    },

    /** Lead a transition to another state, with its condition and its turn. */
    setTransitionTarget(source: string, from: string, index: number, to: string): string | null {
      const located = transitionPointer(source, from, index)
      if (!located || !read(source).states.some(entry => entry.name === to)) return null
      return located.key === to
        ? source
        : renameJsoncProperty(source, childPointer(located.item, located.key), to)
    },

    removeTransition(source: string, from: string, index: number): string | null {
      const located = transitionPointer(source, from, index)
      if (!located) return null
      return located.single
        ? removeJsoncNode(source, located.item)
        : removeJsoncNode(source, childPointer(located.item, located.key))
    },

    /** Move a transition one place earlier (-1) or later (1) in the order the game tries them. */
    moveTransition(source: string, from: string, index: number, delta: -1 | 1): string | null {
      const located = transitionPointer(source, from, index)
      const neighbor = located?.neighbor(delta)
      if (!located?.single || !isObject(neighbor) || Object.keys(neighbor).length !== 1) return null
      const at = Number(lastPointerSegmentOf(located.item))
      return moveJsoncItem(source, parentPointerOf(located.item), at, at + delta)
    },

    setInitialState,

    /** Replace a state's animations: plain names, or `{name: weight}` where a weight is set. */
    setStateAnimations(
      source: string,
      name: string,
      animations: readonly ControllerStateAnimation[]
    ): string | null {
      if (animations.some(item => !item.name.trim())) return null
      const pointer = childPointer(state(name), 'animations')
      const before = jsoncNodeValue(source, pointer)
      // Grouping moves weights between objects. Match by alias and occurrence so
      // an unchanged numeric or boolean weight keeps its JSON type after a move.
      const prior = new Map<string, unknown[]>()
      if (Array.isArray(before))
        for (const row of before) {
          if (!isObject(row)) continue
          for (const [key, weight] of Object.entries(row)) {
            const matches = prior.get(key) ?? []
            matches.push(weight)
            prior.set(key, matches)
          }
        }
      const value: (string | Json)[] = []
      for (const entry of animations) {
        const previous = entry.weight === null ? undefined : prior.get(entry.name)?.shift()
        const weight =
          previous !== undefined && text(previous) === entry.weight ? previous : entry.weight
        if (!entry.grouped)
          value.push(entry.weight === null ? entry.name : { [entry.name]: weight })
        else {
          const group = value.at(-1)
          if (
            !group ||
            typeof group === 'string' ||
            entry.weight === null ||
            Object.hasOwn(group, entry.name)
          )
            return null
          Object.defineProperty(group, entry.name, { value: weight, enumerable: true })
        }
      }
      if (before === undefined)
        return value.length
          ? appendJsoncObjectProperty(source, state(name), 'animations', value)
          : source
      if (!Array.isArray(before)) return null
      let next: string | null = source
      for (let index = before.length - 1; index >= value.length && next; index--)
        next = removeJsoncNode(next, childPointer(pointer, index))
      for (const [index, item] of value.entries()) {
        if (!next) return null
        const original = before[index]
        const target = childPointer(pointer, index)
        if (original === undefined) next = appendJsoncArrayItem(next, pointer, item)
        else if (isObject(original) && typeof item !== 'string') {
          // Change only the affected members of a group. Keep sibling comments and typed literals.
          for (const key of Object.keys(original))
            if (next && !Object.hasOwn(item, key))
              next = removeJsoncNode(next, childPointer(target, key))
          for (const [key, expr] of Object.entries(item)) {
            if (!next) return null
            if (!Object.hasOwn(original, key))
              next = appendJsoncObjectProperty(next, target, key, expr)
            else if (text(original[key]) !== text(expr))
              next = replaceJsoncValue(
                next,
                childPointer(target, key),
                typeof original[key] === 'string' || typeof expr !== 'string'
                  ? expr
                  : fieldLiteral(expr)
              )
          }
        } else if (original !== item) next = replaceJsoncValue(next, target, item)
      }
      return next
    },

    /** Replace a state's `on_entry` or `on_exit` lines; none removes the key. */
    setStateScript(
      source: string,
      name: string,
      key: 'on_entry' | 'on_exit',
      lines: readonly string[]
    ): string | null {
      const pointer = childPointer(state(name), key)
      const present = jsoncNodeValue(source, pointer) !== undefined
      if (!lines.length) return present ? removeJsoncNode(source, pointer) : source
      return present
        ? replaceJsoncValue(source, pointer, [...lines])
        : appendJsoncObjectProperty(source, state(name), key, [...lines])
    },

    editBlendPoint(source: string, name: string, change: TimedChange<number>) {
      return editBlendCurve(source, state(name), change)
    },
    startBlendCurve(source: string, name: string) {
      const blend = jsoncNodeValue(source, childPointer(state(name), 'blend_transition'))
      if (isObject(blend)) return null
      const end = typeof blend === 'number' && blend > 0 ? blend : 0.5
      return putJsoncValue(source, state(name), ['blend_transition'], { '0.0': 1, [end]: 0 })
    },

    /** Set a state's crossfade out in seconds; null or 0 removes it. */
    setBlendTransition(source: string, name: string, seconds: number | null): string | null {
      const pointer = childPointer(state(name), 'blend_transition')
      const present = jsoncNodeValue(source, pointer) !== undefined
      if (!seconds) return present ? removeJsoncNode(source, pointer) : source
      return present
        ? replaceJsoncValue(source, pointer, seconds)
        : appendJsoncObjectProperty(source, state(name), 'blend_transition', seconds)
    }
  }
}
