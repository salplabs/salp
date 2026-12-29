/**
 * A client entity's animation as the game runs it, frame by frame: its
 * scripts, its `animate` list, and the animation controllers that list
 * starts, each a state machine with transitions, entry and exit scripts and
 * blended crossfades. The runtime decides which clips play and at what
 * weight; the animator samples them. Every clip and controller shares one
 * Molang `variable` namespace, and queries come from a scenario.
 *
 * It is written without client-only assumptions where it can be: the
 * controller state machine reads only `states`, `initial_state`,
 * `transitions`, `on_entry`, `on_exit` and `blend_transition`. The
 * `particle_effects` and `sound_effects` a state fires on entry are reported
 * (`takeEnteredStates`) for the host to spawn and play.
 */
import { Molang, type MolangEnvironment, type MolangProgram } from '@salpland/molang'
import { RenderControllerRuntime, type BoneColumns, type RenderFrame } from './renderControllers'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Query values a preview supplies: numbers, or functions read every time. */
export type EntityScenario = Record<string, number | ((...args: unknown[]) => unknown)>

/**
 * A scenario for clips outside an entity, such as a timeline's. `queries`
 * makes the clip's own query values from its clock (seconds it has played, or
 * was sought to), so playing, scrubbing and sampling a time agree.
 */
export type ClipScenario = {
  queries: (now: () => number) => EntityScenario
  /** Variables held at a value, without the `variable.` prefix. */
  variables: Readonly<Record<string, number>>
  /** The entity's scripts, which set the variables its clips read. */
  scripts?: ScriptSource
}

/** The `scripts` of a client entity's description that set variables. */
export type ScriptSource = { initialize?: unknown; pre_animation?: unknown }

/**
 * Variables a scenario holds at a value. Molang reads that value whatever
 * assigns the variable; what scripts write meanwhile is kept, and is the
 * variable's value again once the scenario lets go.
 */
export class HeldVariables {
  private readonly written = new Map<string, unknown>()

  constructor(private readonly variables: Record<string, unknown>) {}

  set(held: Readonly<Record<string, number>>) {
    for (const [name, value] of this.written) {
      if (Object.hasOwn(held, name)) continue
      delete this.variables[name]
      if (value !== undefined) this.variables[name] = value
      this.written.delete(name)
    }
    for (const [name, value] of Object.entries(held)) {
      if (!this.written.has(name)) this.written.set(name, this.variables[name])
      Object.defineProperty(this.variables, name, {
        configurable: true,
        enumerable: true,
        get: () => value,
        set: next => {
          this.written.set(name, next)
        }
      })
    }
  }

  private value(name: string) {
    return this.written.has(name) ? this.written.get(name) : this.variables[name]
  }

  /** Keep original references. A shallow copy per reachable container captures even
   * cyclic and shared values without breaking bindings to compiled dotted paths. */
  copy(
    names: Iterable<string> | undefined,
    previous?: VariableSnapshot,
    bindings?: Iterable<object>
  ): VariableSnapshot {
    const roots: Json = Object.create(null)
    let objects: Map<Json, Json> | undefined
    const remember = (value: unknown) => {
      if (!value || typeof value !== 'object' || objects?.has(value as Json)) return
      objects ??= new Map()
      // Molang arrays can have named members, including one named "slice".
      const copy: Json = { ...(value as Json) }
      if (Array.isArray(value)) copy.length = value.length
      objects.set(value as Json, copy)
    }
    if (bindings) for (const target of bindings) remember(target)
    if (previous?.objects) for (const target of previous.objects.keys()) remember(target)
    for (const name of names ?? Object.keys(this.variables)) {
      roots[name] = this.value(name)
      remember(roots[name])
    }
    // Map iteration includes the children discovered while visiting their parents.
    if (objects)
      for (const value of objects.values())
        for (const child of Object.values(value)) remember(child)
    return { roots, objects, all: names === undefined }
  }

  /** Undo the sample in place, keeping writes the clip made after it was shown. */
  restore(snapshot: VariableSnapshot, shown?: VariableSnapshot) {
    if (snapshot.all)
      for (const name of Object.keys(this.variables)) {
        if (Object.hasOwn(snapshot.roots, name)) continue
        if (shown && keepWrite(this.value(name), undefined, shown.roots[name], shown)) continue
        if (this.written.has(name)) this.written.set(name, undefined)
        else delete this.variables[name]
      }
    for (const name in snapshot.roots) {
      const value = snapshot.roots[name]
      if (shown && keepWrite(this.value(name), value, shown.roots[name], shown)) continue
      if (this.written.has(name)) this.written.set(name, value)
      else if (value === undefined) delete this.variables[name]
      else this.variables[name] = value
    }
    if (!snapshot.objects) return
    for (const [target, before] of snapshot.objects) {
      const after = shown?.objects?.get(target)
      let length = before.length as number
      if (Array.isArray(target) && after && target.length !== after.length) length = target.length
      for (const key of Object.keys(target)) {
        if (shown && after && keepWrite(target[key], before[key], after[key], shown)) {
          // A clip may have overwritten an element the fractional step appended.
          const index = Number(key)
          if (
            Array.isArray(target) &&
            index >= length &&
            index < target.length &&
            Number.isInteger(index) &&
            String(index) === key
          )
            length = index + 1
          continue
        }
        if (!Object.hasOwn(before, key)) delete target[key]
        else if (!Object.is(target[key], before[key])) target[key] = before[key]
      }
      for (const key of Object.keys(before))
        if (!Object.hasOwn(target, key)) target[key] = before[key]
      if (Array.isArray(target) && target.length !== length) target.length = length
    }
  }

  /** A curve sample may write different indices than the live clip. */
  copyWrites(indexed: IndexedWrites, snapshot: VariableSnapshot) {
    const copy: IndexedWrites = new WeakMap()
    const remember = (target: object) => {
      const writes = indexed.get(target)
      if (writes) copy.set(target, { keys: new Set(writes.keys), length: writes.length })
    }
    remember(this.variables)
    if (snapshot.objects) for (const target of snapshot.objects.keys()) remember(target)
    return copy
  }

  /** Keep the structs to which compiled paths bind when starting over. */
  clear(names: Iterable<string>, indexed?: IndexedWrites) {
    if (indexed) {
      const seen = new Set<Json>([this.variables])
      for (const container of seen) {
        const writes = indexed.get(container)
        if (writes) {
          for (const key of writes.keys) {
            if (container === this.variables && this.written.has(String(key)))
              this.written.set(String(key), undefined)
            else Reflect.deleteProperty(container, key)
          }
          if (Array.isArray(container) && writes.length !== undefined) {
            // Molang fills gaps with null when extending an array.
            while (container.length > writes.length && container[container.length - 1] == null)
              container.length--
          }
        }
        for (const key of Object.keys(container)) {
          const value = container === this.variables ? this.value(key) : container[key]
          if (value && typeof value === 'object') seen.add(value as Json)
        }
      }
    }
    let pending: Set<Json> | undefined
    for (const name of names) {
      const value = this.value(name)
      if (this.written.has(name)) this.written.set(name, undefined)
      else if (isObject(value)) (pending ??= new Set()).add(value)
      else delete this.variables[name]
    }
    if (pending)
      for (const struct of pending)
        for (const key of Object.keys(struct)) {
          const child = struct[key]
          if (isObject(child)) pending.add(child)
          else delete struct[key]
        }
  }
}

export type IndexedWrites = WeakMap<object, { keys: Set<string | number>; length?: number }>
export type VariableSnapshot = {
  all: boolean
  roots: Json
  objects?: Map<Json, Json>
}

/** If the fractional step replaced a container, a subsequent clip write
 * inside it must survive too. Unchanged references are restored in place. */
function keepWrite(current: unknown, before: unknown, after: unknown, shown: VariableSnapshot) {
  if (current !== after) return true
  if (current === before || !current || typeof current !== 'object') return false
  const pending = new Set([current as Json])
  for (const target of pending) {
    const saved = shown.objects?.get(target) as Json | undefined
    if (!saved || (Array.isArray(target) && target.length !== saved.length)) return true
    for (const key of Object.keys(saved)) if (!Object.hasOwn(target, key)) return true
    for (const key of Object.keys(target)) {
      const child = target[key]
      if (child !== saved[key]) return true
      if (child && typeof child === 'object') pending.add(child as Json)
    }
  }
  return false
}

/** What the runtime reads: the client entity's description and its parts. */
export type EntityDefinition = {
  /** `minecraft:client_entity.description` (or an attachable's). */
  description: unknown
  /** Animation controllers by identifier. */
  controllers: Record<string, unknown>
  /** Render controllers by identifier: every one the description lists. */
  renderControllers?: Record<string, unknown>
}

/** The runtime's view of one clip: whether a non-looping clip has finished. */
export type ClipStatus = { finished(): boolean }

/** One recorded frame: what the entity did at `time` (its `life_time`). */
export type TraceFrame = {
  time: number
  states: Record<string, string>
  /** Numeric variables by name, without the `variable.` prefix. */
  variables: Record<string, number>
  /** Clip weights by identifier. */
  clips: Record<string, number>
}

/** A transition of a controller's current state, with its condition's value now. */
export type TransitionInspection = { target: string; condition: string; value: number | null }

/** Frames the trace keeps: ten seconds at sixty frames a second. */
const TRACE_FRAMES = 600

/** A clip the runtime wants this frame, at `weight`; `restart` when a state entered it. */
export type ClipRequest = { id: string; weight: number; restart: boolean }

const MAX_DEPTH = 8

/** A particle or sound a controller state fires as the entity enters it. */
export type StateEffect = {
  effect: string
  locator?: string
  bind_to_actor?: boolean
  pre_effect_script?: string
}

/** A controller state the entity entered, with the effects it fires. */
export type EnteredState = {
  controller: string
  state: string
  particles: StateEffect[]
  sounds: StateEffect[]
  /** Refresh late particle documents without replaying entry effects. */
  refreshParticles?: true
}

/** Entered states kept for a host that stops collecting them. */
const ENTERED_STATES = 64

type CompiledNumExpr =
  | { readonly kind: 'literal'; readonly value: number }
  | { readonly kind: 'program'; readonly program: MolangProgram }

type CompiledCurve = {
  readonly keys: Float64Array
  readonly values: Float64Array
}

function compileNumExpr(molang: Molang, expression: unknown, fallback = 0): CompiledNumExpr {
  if (typeof expression === 'number') return { kind: 'literal', value: expression }
  if (typeof expression === 'boolean') return { kind: 'literal', value: expression ? 1 : 0 }
  if (typeof expression !== 'string' || !expression.trim()) {
    return { kind: 'literal', value: fallback }
  }
  try {
    const program = molang.compile(expression)
    if (program.isStatic && !program.hasAssignments && program.staticValue !== undefined) {
      return { kind: 'literal', value: program.staticValue }
    }
    return { kind: 'program', program }
  } catch {
    // Matches Molang.execute(): a syntax error evaluates to 0.
    return { kind: 'literal', value: 0 }
  }
}

function runCompiled(expr: CompiledNumExpr, env: MolangEnvironment): number {
  if (expr.kind === 'literal') return expr.value
  const value = expr.program.run(env)
  return typeof value === 'number' ? value : value ? 1 : 0
}

/** A state's `particle_effects` or `sound_effects`: entries naming an effect. */
function stateEffects(value: unknown): StateEffect[] {
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
    (entry): entry is StateEffect =>
      isObject(entry) && typeof entry.effect === 'string' && entry.effect.trim() !== ''
  )
}

/** What entering `state` of `controller` fires. */
function enteredState(controller: string, state: string, data: Json): EnteredState {
  return {
    controller,
    state,
    particles: stateEffects(data.particle_effects),
    sounds: stateEffects(data.sound_effects)
  }
}

/** Molang that never throws: a broken line evaluates to 0. */
function run(molang: Molang, expression: unknown): number {
  if (typeof expression === 'number') return expression
  if (typeof expression === 'boolean') return expression ? 1 : 0
  if (typeof expression !== 'string' || !expression.trim()) return 0
  const value = molang.execute(expression)
  return typeof value === 'number' ? value : value ? 1 : 0
}

/** A script's lines; those of a `{ … }` block written over several lines are one. */
function lines(value: unknown): string[] {
  const result: string[] = []
  let open = 0
  for (const line of Array.isArray(value) ? value : [value]) {
    if (typeof line !== 'string' || !line.trim()) continue
    if (open > 0) result[result.length - 1] += `\n${line}`
    else result.push(line)
    for (const [brace] of line.replace(/'[^']*'/g, '').matchAll(/[{}]/g))
      open = Math.max(0, open + (brace === '{' ? 1 : -1))
  }
  return result
}

/**
 * Variables the game sets itself, at what they are for an entity on its feet.
 * Humanoid scripts divide their walk by `gliding_speed_value`.
 */
const GAME_VARIABLES: Readonly<Record<string, number>> = { gliding_speed_value: 1 }

/** An entity's `scripts.initialize` and `scripts.pre_animation`, run in `environment`. */
export class EntityScripts {
  /** The variables the scripts (or the game before them) set. */
  readonly assigned = new Set(Object.keys(GAME_VARIABLES))
  indexedAssignments = false
  private readonly initialize: CompiledNumExpr[]
  private readonly preAnimation: CompiledNumExpr[]

  constructor(
    source: ScriptSource,
    molang: Molang,
    private readonly environment: MolangEnvironment,
    private readonly variables: Record<string, unknown>
  ) {
    const compile = (runtime: Molang, line: string) => {
      const expression = compileNumExpr(runtime, line)
      if (expression.kind === 'program' && expression.program.indexedAssignments)
        this.indexedAssignments = true
      if (expression.kind === 'program' && expression.program.assignedVariables)
        for (const name of expression.program.assignedVariables) this.assigned.add(name)
      return expression
    }
    this.preAnimation = lines(source.pre_animation).map(line => compile(molang, line))
    // Collect targets before the first reset, but resolve dotted paths at execution:
    // earlier initialization lines may establish aliases that later lines write.
    const initialize = lines(source.initialize)
    const startup = initialize.length
      ? new Molang(environment, { dynamicPaths: true, flatPaths: false })
      : molang
    this.initialize = initialize.map(line => compile(startup, line))
  }

  start() {
    Object.assign(this.variables, GAME_VARIABLES)
    for (const line of this.initialize) runCompiled(line, this.environment)
  }

  get hasPreAnimation() {
    return this.preAnimation.length > 0
  }

  /** One frame: `pre_animation`. */
  frame() {
    for (const line of this.preAnimation) runCompiled(line, this.environment)
  }
}

/** `["a", {"b": "expr"}]` as (name, weight expression) pairs. */
function weighted(entries: unknown): [string, unknown][] {
  const result: [string, unknown][] = []
  for (const entry of Array.isArray(entries) ? entries : entries === undefined ? [] : [entries])
    if (typeof entry === 'string') result.push([entry, 1])
    else if (isObject(entry))
      for (const [name, weight] of Object.entries(entry)) result.push([name, weight])
  return result
}

function compileCurve(curve: unknown): CompiledCurve | null {
  if (!isObject(curve)) return null
  const pairs: [number, number][] = []
  for (const [key, value] of Object.entries(curve)) {
    const nk = Number(key)
    const nv = Number(value)
    if (Number.isFinite(nk) && Number.isFinite(nv)) pairs.push([nk, nv])
  }
  if (!pairs.length) return null
  pairs.sort((left, right) => left[0] - right[0])
  const keys = new Float64Array(pairs.length)
  const values = new Float64Array(pairs.length)
  for (let i = 0; i < pairs.length; i++) {
    keys[i] = pairs[i]![0]
    values[i] = pairs[i]![1]
  }
  return { keys, values }
}

function sampleCompiledCurve(curve: CompiledCurve, input: number): number {
  const { keys, values } = curve
  const len = keys.length
  if (input <= keys[0]!) return values[0]!
  const last = len - 1
  if (input >= keys[last]!) return values[last]!
  for (let index = 1; index < len; index++) {
    const key = keys[index]!
    if (input <= key) {
      const previousKey = keys[index - 1]!
      const previousValue = values[index - 1]!
      const t = (input - previousKey) / (key - previousKey || 1)
      return previousValue + (values[index]! - previousValue) * t
    }
  }
  return values[last]!
}

/** A `remap_curve` (`{"0.0": 0, "1.0": 1}`) sampled at `input`, linearly, clamped. */
export function remapCurve(curve: unknown, input: number): number {
  const compiled = compileCurve(curve)
  return compiled ? sampleCompiledCurve(compiled, input) : input
}

type CompiledRemap = {
  readonly target: string
  readonly input: CompiledNumExpr
  readonly curve: CompiledCurve | null
}

type CompiledTransition = {
  readonly target: string
  readonly rawCondition: unknown
  readonly condition: CompiledNumExpr
}

type ClipSlot = { frame: number; request: ClipRequest }
type CompiledAnimation = {
  // Resolve only when active. Constructing a controller runs entry scripts.
  target?: ControllerRuntime | ClipSlot
  /** The clip or controller, its alias resolved. */
  readonly id: string
  readonly weight: CompiledNumExpr
  readonly dynamic: boolean
  readonly queries: readonly string[]
}

type CompiledState = {
  readonly onEntry: CompiledNumExpr[]
  readonly onExit: CompiledNumExpr[]
  readonly transitions: CompiledTransition[]
  readonly animations: CompiledAnimation[]
  readonly blendCurve: CompiledCurve | null
  readonly blendDuration: number
  readonly entered: EnteredState
  /** The variables it remaps each frame. */
  readonly remaps: CompiledRemap[]
  /** The `pre_effect_script` lines of the particles it fires on entry. */
  readonly preEffects: CompiledNumExpr[]
}

/** `["a", {"b": "weight"}]` with aliases resolved and weights compiled. */
function compileAnimations(
  molang: Molang,
  aliases: Json,
  entries: [string, unknown][]
): CompiledAnimation[] {
  return entries.map(([name, weight]) => {
    const alias = aliases[name]
    const expression = compileNumExpr(molang, weight, 1)
    return {
      id: typeof alias === 'string' ? alias : name,
      weight: expression,
      dynamic:
        expression.kind === 'program' &&
        (expression.program.hasAssignments ||
          /\bmath\.(?:random|die_roll)/i.test(expression.program.source)),
      queries:
        typeof weight === 'string'
          ? Array.from(weight.matchAll(/\b(?:q|query)\.([a-z0-9_]+)/gi), match =>
              match[1]!.toLowerCase()
            )
          : []
    }
  })
}

/** `variables`: `{"x": {"input": "expr", "remap_curve": {…}}}`. */
function compileRemaps(molang: Molang, variables: unknown): CompiledRemap[] {
  return Object.entries(isObject(variables) ? variables : {}).flatMap(([name, definition]) =>
    isObject(definition)
      ? {
          target: name.replace(/^(?:variable|v)\./i, '').toLowerCase(),
          input: compileNumExpr(molang, definition.input, 0),
          curve: compileCurve(definition.remap_curve)
        }
      : []
  )
}

function compileState(
  molang: Molang,
  aliases: Json,
  controller: string,
  name: string,
  data: Json
): CompiledState {
  const script = (value: unknown) => lines(value).map(line => compileNumExpr(molang, line))
  const blend = data.blend_transition
  const entered = enteredState(controller, name, data)
  return {
    onEntry: script(data.on_entry),
    onExit: script(data.on_exit),
    transitions: weighted(data.transitions).map(([target, rawCondition]) => ({
      target,
      rawCondition,
      condition: compileNumExpr(molang, rawCondition)
    })),
    animations: compileAnimations(molang, aliases, weighted(data.animations)),
    blendCurve: compileCurve(blend),
    blendDuration: isObject(blend)
      ? Math.max(0, ...Object.keys(blend).map(Number).filter(Number.isFinite))
      : typeof blend === 'number'
        ? Math.max(0, blend)
        : 0,
    entered,
    remaps: compileRemaps(molang, data.variables),
    preEffects: entered.particles.flatMap(particle => script(particle.pre_effect_script))
  }
}

/** One animation controller: its current state and any crossfade out of the last. */
class ControllerRuntime {
  private readonly states = new Map<string, CompiledState>()
  /** `variables` of the controller itself, which every state shares. */
  private readonly remaps: CompiledRemap[]
  /** The current state's name. */
  current: string
  previous: CompiledState | null = null
  private blendDuration = 0
  private blendElapsed = 0
  private blendCurve: CompiledCurve | null = null
  /** The state entered since the last frame, whose clips restart. */
  entered = true
  stateTime = 0
  lastFrame = -1
  pendingRefresh?: EnteredState

  constructor(
    readonly id: string,
    controller: Json,
    molang: Molang,
    private readonly environment: MolangEnvironment,
    private readonly variables: Record<string, unknown>,
    aliases: Json,
    private readonly onEnter: (state: CompiledState) => void
  ) {
    this.remaps = compileRemaps(molang, controller.variables)
    const states = isObject(controller.states) ? controller.states : {}
    for (const [name, data] of Object.entries(states))
      this.states.set(name, compileState(molang, aliases, id, name, isObject(data) ? data : {}))
    const initial =
      typeof controller.initial_state === 'string' ? controller.initial_state : 'default'
    this.current = this.states.has(initial) ? initial : (Object.keys(states)[0] ?? initial)
    // A controller without states stays in an empty one.
    if (!this.states.size)
      this.states.set(this.current, compileState(molang, aliases, id, this.current, {}))
    this.remap(this.remaps)
    this.enter(this.state)
  }

  get blending() {
    return this.previous !== null
  }

  /** The current state. */
  get state(): CompiledState {
    return this.states.get(this.current)!
  }

  private enter(state: CompiledState) {
    this.pendingRefresh = undefined
    this.remap(state.remaps)
    for (const line of state.onEntry) runCompiled(line, this.environment)
    this.onEnter(state)
  }

  /**
   * Advance by `delta` seconds: take at most one transition (the first whose
   * condition holds), running the old state's `on_exit` and the new state's
   * `on_entry`, and start the new state's crossfade.
   */
  step(delta: number, frame: number) {
    this.entered = this.lastFrame === -1
    this.lastFrame = frame
    this.stateTime += delta
    if (this.previous !== null) {
      this.blendElapsed += delta
      if (this.blendElapsed >= this.blendDuration) this.previous = null
    }
    const { transitions, onExit, blendCurve, blendDuration } = this.state
    for (const { target, condition } of transitions) {
      const next = this.states.get(target)
      if (!next || runCompiled(condition, this.environment) === 0) continue
      for (const line of onExit) runCompiled(line, this.environment)
      this.blendCurve = blendCurve
      this.blendDuration = blendDuration
      this.previous = blendDuration > 0 ? this.state : null
      this.blendElapsed = 0
      this.current = target
      this.entered = true
      this.stateTime = 0
      this.enter(next)
      break
    }
    return this.entered
  }

  get outgoingWeight() {
    if (!this.previous) return 0
    const outgoing = this.blendCurve
      ? sampleCompiledCurve(this.blendCurve, this.blendElapsed)
      : 1 - this.blendElapsed / this.blendDuration
    return Math.min(1, Math.max(0, outgoing))
  }

  /**
   * `variables` remap curves: `variable.x = remap(input)` each frame, for the
   * controller, the state fading out and the current one, which wins.
   */
  remapVariables() {
    this.remap(this.remaps)
    if (this.previous) this.remap(this.previous.remaps)
    this.remap(this.state.remaps)
    return this.remaps.length > 0 || this.state.remaps.length > 0 || !!this.previous?.remaps.length
  }

  private remap(remaps: readonly CompiledRemap[]) {
    for (const { target, input, curve } of remaps) {
      const value = runCompiled(input, this.environment)
      this.variables[target] = curve ? sampleCompiledCurve(curve, value) : value
    }
  }
}

/** Queries the runtime answers itself; a scenario never replaces them. */
const OWN_QUERIES = [
  'life_time',
  'delta_time',
  'anim_time',
  'all_animations_finished',
  'any_animation_finished'
]

/**
 * The runtime. `clipStatus` reports on clips by identifier so controllers can
 * read `query.all_animations_finished` and `query.any_animation_finished`.
 */
export class EntityRuntime {
  /** The `variable` namespace every clip and controller of the entity shares. */
  readonly variables: Record<string, unknown> = {}
  private readonly heldVariables = new HeldVariables(this.variables)
  /** The scenario's queries plus the entity's own (`life_time`). */
  readonly query: Record<string, unknown>
  private readonly molang: Molang
  private readonly environment: MolangEnvironment
  /** `temp`, cleared every frame. */
  private readonly temp: Record<string, unknown> = {}
  private readonly controllers = new Map<string, ControllerRuntime>()
  private readonly controllerData = new Map<string, Json>()
  private readonly aliases: Json
  private readonly description: Json
  private readonly scripts: EntityScripts
  private readonly startedEntries: CompiledAnimation[]
  private readonly scaleExpr: CompiledNumExpr | null
  private readonly scaleXExpr: CompiledNumExpr | null
  private readonly scaleYExpr: CompiledNumExpr | null
  private readonly scaleZExpr: CompiledNumExpr | null
  private lifeTime = 0
  private deltaTime = 0
  private frame = 0
  /** The controller whose transitions are being evaluated, for its queries. */
  private evaluating: ControllerRuntime | null = null
  private readonly requests: ClipRequest[] = []
  private readonly slots = new Map<string, ClipSlot>()
  /** Bind once per clip. Aliases and multiple controllers add into the same slot. */
  clipSlot(id: string): ClipSlot {
    let slot = this.slots.get(id)
    if (!slot)
      this.slots.set(id, (slot = { frame: -1, request: { id, weight: 0, restart: false } }))
    return slot
  }

  activeRequest(slot: ClipSlot) {
    return slot.frame === this.frame ? slot.request : undefined
  }
  private renderer: RenderControllerRuntime | null = null
  private readonly traceFrames: TraceFrame[] = []
  private readonly definition: EntityDefinition
  /** States entered since the host last took them, oldest first. */
  private enteredStates: EnteredState[] = []
  private resumedParticles = false
  private timedActivation = false

  constructor(
    definition: EntityDefinition,
    scenario: EntityScenario = {},
    private readonly clipStatus: (id: string) => ClipStatus | undefined = () => undefined,
    private readonly recordHistory = true
  ) {
    this.definition = definition
    this.description = isObject(definition.description) ? definition.description : {}
    this.aliases = isObject(this.description.animations) ? this.description.animations : {}
    const scripts = isObject(this.description.scripts) ? this.description.scripts : {}
    this.query = {
      ...scenario,
      life_time: () => this.lifeTime,
      delta_time: () => this.deltaTime,
      // In a controller's transitions: the time since its state was entered.
      anim_time: () => this.evaluating?.stateTime ?? 0,
      all_animations_finished: () => (this.stateClipsFinished('all') ? 1 : 0),
      any_animation_finished: () => (this.stateClipsFinished('any') ? 1 : 0)
    }
    // Containers stay the same objects: compiled Molang binds to them.
    this.environment = {
      query: this.query as MolangEnvironment,
      variable: this.variables as MolangEnvironment,
      temp: this.temp as MolangEnvironment,
      context: {}
    }
    this.molang = new Molang(this.environment, { useCache: true })
    for (const [id, controller] of Object.entries(definition.controllers))
      if (isObject(controller)) this.controllerData.set(id, controller)
    this.scripts = new EntityScripts(scripts, this.molang, this.environment, this.variables)
    this.scripts.start()
    const rawStarted: [string, unknown][] =
      'animate' in scripts
        ? weighted(scripts.animate)
        : weighted(this.description.animation_controllers).map(([name, value]) =>
            typeof value === 'string' ? [value, 1] : [name, 1]
          )
    this.startedEntries = compileAnimations(this.molang, this.aliases, rawStarted)
    this.scaleExpr = 'scale' in scripts ? compileNumExpr(this.molang, scripts.scale, 1) : null
    this.scaleXExpr = 'scaleX' in scripts ? compileNumExpr(this.molang, scripts.scaleX, 1) : null
    this.scaleYExpr = 'scaleY' in scripts ? compileNumExpr(this.molang, scripts.scaleY, 1) : null
    this.scaleZExpr = 'scaleZ' in scripts ? compileNumExpr(this.molang, scripts.scaleZ, 1) : null
  }

  /**
   * Replace the scenario's queries and the variables it holds; entity queries
   * (`life_time`) stay the runtime's.
   */
  setScenario(scenario: EntityScenario, variables: Readonly<Record<string, number>> = {}) {
    this.heldVariables.set(variables)
    for (const key of Object.keys(this.query))
      if (!OWN_QUERIES.includes(key)) delete this.query[key]
    Object.assign(this.query, scenario, {
      life_time: this.query.life_time,
      delta_time: this.query.delta_time,
      anim_time: this.query.anim_time,
      all_animations_finished: this.query.all_animations_finished,
      any_animation_finished: this.query.any_animation_finished
    })
  }

  /**
   * What the entity's render controllers draw now, for a model with `bones`:
   * the same scope as its animation, so a variable `pre_animation` sets picks
   * a texture and a scenario's `is_baby` hides a part.
   */
  render(bones: readonly string[]): RenderFrame {
    return this.renderControllersForDraw().frame(bones)
  }

  draw(columns: BoneColumns) {
    return this.renderControllersForDraw().draw(columns)
  }

  private renderControllersForDraw() {
    return (this.renderer ??= new RenderControllerRuntime(
      this.description,
      this.definition.renderControllers ?? {},
      this.environment
    ))
  }

  /**
   * The size `scripts.scale` (and `scaleX`, `scaleY`, `scaleZ` over it) gives
   * the entity now, per axis.
   */
  scale(): [number, number, number] {
    const uniform = this.scaleExpr ? runCompiled(this.scaleExpr, this.environment) : 1
    return [
      this.scaleXExpr ? uniform * runCompiled(this.scaleXExpr, this.environment) : uniform,
      this.scaleYExpr ? uniform * runCompiled(this.scaleYExpr, this.environment) : uniform,
      this.scaleZExpr ? uniform * runCompiled(this.scaleZExpr, this.environment) : uniform
    ]
  }

  /** Evaluate Molang in the entity's scope (a debugger's watch, a test). */
  evaluate(expression: string): number {
    return run(this.molang, expression)
  }

  /**
   * Whether a running controller sits in a state it can leave: frames are
   * then needed to notice a condition turning true (a once clip ending, a
   * timer, a scenario change between frames).
   */
  get mayTransition(): boolean {
    for (const controller of this.controllers.values()) {
      if (
        controller.lastFrame === this.frame &&
        (controller.blending || controller.state.transitions.length > 0)
      )
        return true
    }
    return false
  }

  /** Clocks and script values may change a weight even without a state transition. */
  get needsFrames(): boolean {
    return this.timedActivation || this.scripts.hasPreAnimation || this.mayTransition
  }

  get time() {
    return this.lifeTime
  }

  /** Recorded frames, oldest first. Playback-only hosts omit snapshots. */
  get trace(): readonly TraceFrame[] {
    return this.traceFrames
  }

  /** The most recently recorded trace frame, or undefined if none. */
  get latestTrace(): TraceFrame | undefined {
    return this.traceFrames.at(-1)
  }

  private record() {
    const variables: Record<string, number> = {}
    for (const key in this.variables) {
      const value = this.variables[key]
      // Every entity has these; they are worth recording once they change.
      if (value === GAME_VARIABLES[key]) continue
      if (typeof value === 'number' && Number.isFinite(value)) variables[key] = value
    }
    const clips: Record<string, number> = {}
    for (const { id, weight } of this.requests) clips[id] = weight
    this.traceFrames.push({ time: this.lifeTime, states: this.states, variables, clips })
    if (this.traceFrames.length > TRACE_FRAMES) this.traceFrames.shift()
  }

  /**
   * The transitions out of a controller's current state, in the order the
   * game tries them, with each condition's value now: why a transition has
   * not fired. Inspection can evaluate assignments but must not advance the simulation.
   */
  inspectTransitions(controllerId: string): TransitionInspection[] {
    const controller = this.controllers.get(controllerId)
    if (!controller) return []
    const { transitions } = controller.state
    // A dotted path may still bind an object that a script has since replaced.
    // Restore those containers too, so inspection can use the actual programs.
    let bindings: object[] | undefined
    for (const { condition } of transitions) {
      if (condition.kind !== 'program' || !condition.program.hasAssignments) continue
      bindings ??= [this.environment]
      if (condition.program.boundObjects)
        for (const target of condition.program.boundObjects) bindings.push(target)
    }
    const saved = bindings ? this.heldVariables.copy(undefined, undefined, bindings) : undefined
    this.evaluating = controller
    try {
      return transitions.map(({ target, rawCondition, condition }) => {
        const text = typeof rawCondition === 'string' ? rawCondition : JSON.stringify(rawCondition)
        let value: number | null
        try {
          value = runCompiled(condition, this.environment)
          if (!Number.isFinite(value)) value = null
        } catch {
          value = null
        }
        return { target, condition: text, value }
      })
    } finally {
      this.evaluating = null
      if (saved) this.heldVariables.restore(saved)
    }
  }

  /** A silent advance skips entries but still owes late documents to resumed states. */
  discardEntries() {
    this.enteredStates.length = 0
  }

  /**
   * The controller states entered since the last call, oldest first, with
   * the particles and sounds each fires; the host spawns and plays them.
   */
  takeEnteredStates(): EnteredState[] {
    const entered = this.enteredStates
    this.enteredStates = []
    // Late documents cannot displace genuine entries from the bounded queue.
    if (this.resumedParticles) {
      this.resumedParticles = false
      for (const controller of this.controllers.values()) {
        if (controller.lastFrame !== this.frame || !controller.pendingRefresh) continue
        entered.push(controller.pendingRefresh)
        controller.pendingRefresh = undefined
      }
    }
    return entered
  }

  /** Running states to refresh now. Inactive states refresh loaded particles on resume. */
  activeStates(loadedParticles?: ReadonlySet<string>): EnteredState[] {
    const states: EnteredState[] = []
    for (const controller of this.controllers.values()) {
      const state = controller.state.entered
      if (controller.lastFrame === this.frame) states.push(state)
      else if (loadedParticles && state.particles.some(p => loadedParticles.has(p.effect)))
        controller.pendingRefresh = { ...state, refreshParticles: true }
    }
    return states
  }

  /** The clips of the last frame, for samples between frames. */
  get current(): readonly ClipRequest[] {
    return this.requests
  }

  /** The current state of each controller the entity has run, by identifier. */
  get states(): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [id, controller] of this.controllers) result[id] = controller.current
    return result
  }

  /**
   * One frame: `pre_animation`, then the `animate` list (or a 1.8.0 entity's
   * `animation_controllers`) with controllers stepping by `delta` seconds.
   * Returns borrowed requests valid until the next tick.
   */
  tick(delta: number): ClipRequest[] {
    this.frame++
    this.timedActivation = false
    this.deltaTime = Math.max(0, delta)
    this.lifeTime += this.deltaTime
    for (const key in this.temp) delete this.temp[key]
    this.scripts.frame()
    this.requests.length = 0
    for (const entry of this.startedEntries) this.visit(entry, 1, false, 0)
    if (delta > 0 && this.recordHistory) this.record()
    return this.requests
  }

  private visit(
    entry: CompiledAnimation,
    parentWeight: number,
    restart: boolean,
    depth: number
  ): void {
    const { id } = entry
    const condition = runCompiled(entry.weight, this.environment)
    // Check both active and delayed clips and controllers. Numeric scenario
    // values wait for host updates, while clocks and tracks are functions.
    if (!this.timedActivation) {
      this.timedActivation = entry.dynamic
      for (const query of entry.queries)
        if (typeof this.query[query] === 'function') {
          this.timedActivation = true
          break
        }
    }
    if (condition <= 0) return
    const weight = parentWeight * condition
    // A clip fading in from nothing still restarts on the frame its state is entered.
    if ((weight <= 0 && !restart) || depth > MAX_DEPTH) return
    let target = entry.target
    if (!target) {
      const data = this.controllerData.get(id)
      entry.target = target = data ? this.controller(id, data) : this.clipSlot(id)
    }
    if ('request' in target) {
      const request = target.request
      if (target.frame === this.frame) {
        request.weight += weight
        request.restart ||= restart
      } else {
        target.frame = this.frame
        request.weight = weight
        request.restart = restart
        this.requests.push(request)
      }
      return
    }
    const controller = target
    // Multiple parents contribute weight, but share one controller clock and transition.
    if (controller.remapVariables()) this.timedActivation = true
    if (controller.lastFrame !== this.frame) {
      this.evaluating = controller
      // Entry or exit scripts may have changed a condition already evaluated
      // earlier in this frame. Give that path one more frame to observe it.
      if (controller.step(this.deltaTime, this.frame)) this.timedActivation = true
      this.evaluating = null
      if (controller.pendingRefresh) this.resumedParticles = true
    }
    const fade = controller.outgoingWeight
    for (const child of controller.state.animations)
      this.visit(child, weight * (1 - fade), restart || controller.entered, depth + 1)
    if (controller.previous)
      for (const child of controller.previous.animations)
        this.visit(child, weight * fade, restart, depth + 1)
  }

  private controller(id: string, data: Json): ControllerRuntime {
    let controller = this.controllers.get(id)
    if (!controller) {
      controller = new ControllerRuntime(
        id,
        data,
        this.molang,
        this.environment,
        this.variables,
        this.aliases,
        state => this.enter(state)
      )
      this.controllers.set(id, controller)
    }
    return controller
  }

  /** Note a state entered: its particles' `pre_effect_script` runs now, in the entity's scope. */
  private enter({ entered, preEffects }: CompiledState) {
    for (const line of preEffects) runCompiled(line, this.environment)
    this.enteredStates.push(entered)
    if (this.enteredStates.length > ENTERED_STATES)
      this.enteredStates.splice(0, this.enteredStates.length - ENTERED_STATES)
  }

  /** Whether all (or any) clips of the evaluating controller's state finished. */
  private stateClipsFinished(mode: 'all' | 'any'): boolean {
    const controller = this.evaluating
    if (!controller) return false
    const finished = ({ id }: CompiledAnimation) => this.clipStatus(id)?.finished() ?? false
    const { animations } = controller.state
    return mode === 'all' ? animations.every(finished) : animations.some(finished)
  }
}
