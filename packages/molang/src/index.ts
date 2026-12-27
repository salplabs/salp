import {
  compileProgram,
  evaluate,
  finishResult,
  installMathEnvironment,
  markEnvironmentFlatKeys,
  normalizeResult
} from './runtime'
import { Compiler } from './compiler'
import type { MolangEnvironment, MolangOptions, MolangValue } from './types'

export type { MolangEnvironment, MolangOptions, MolangValue } from './types'
export { onIndexedWrite } from './runtime'
export { molangRandomBuiltins } from './math'

const sharedProgramCache = new Map<string, MolangProgram>()
const sharedNestedProgramCache = new Map<string, MolangProgram>()
const slottedProgramCaches = new WeakMap<object, Map<string, MolangProgram>>()
const slottedNestedProgramCaches = new WeakMap<object, Map<string, MolangProgram>>()
const sharedProgramCacheLimit = 4096
const preparedProgramEnvironments = new WeakSet<object>()

function sharedDynamicCache(
  allowFlatPaths: boolean,
  slots?: Readonly<Record<string, number>>
): Map<string, MolangProgram> {
  if (!slots) return allowFlatPaths ? sharedProgramCache : sharedNestedProgramCache
  const mapBySlots = allowFlatPaths ? slottedProgramCaches : slottedNestedProgramCaches
  let cache = mapBySlots.get(slots)
  if (!cache) {
    cache = new Map<string, MolangProgram>()
    mapBySlots.set(slots, cache)
  }
  return cache
}

function prepareProgramEnvironment(environment: MolangEnvironment) {
  if (preparedProgramEnvironments.has(environment)) return
  markEnvironmentFlatKeys(environment)
  installMathEnvironment(environment)
  preparedProgramEnvironments.add(environment)
}

export type MolangProgram = {
  readonly source: string
  readonly isStatic: boolean
  readonly hasAssignments: boolean
  /** Statically bound host variable paths written by assignments or for_each targets. */
  readonly assignedVariables?: ReadonlySet<string>
  /** Static containers an assigning program can still access after a path was rebound. */
  readonly boundObjects?: ReadonlySet<object>
  readonly indexedAssignments?: boolean
  readonly staticValue?: number
  /** Execute the compiled program against a prepared environment. */
  readonly execute: (environment: MolangEnvironment, slots?: Float64Array) => MolangValue
  /** Internal renderer path: the caller has already prepared the environment. */
  readonly run: (environment: MolangEnvironment, slots?: Float64Array) => MolangValue
}

export class Molang {
  private readonly environment: MolangEnvironment
  private readonly compiler: Compiler
  private readonly programCache: Record<string, MolangProgram> = Object.create(null)
  private readonly dynamicCache: Map<string, MolangProgram>
  private dynamicCompiler?: Compiler
  private readonly flatPaths: boolean
  private readonly slots?: MolangOptions['slots']
  private readonly useCache: boolean
  private readonly dynamicPaths: boolean
  private latestProgram?: MolangProgram

  constructor(environment: MolangEnvironment = {}, options: MolangOptions = {}) {
    this.environment = environment
    this.useCache = options.useCache ?? false
    this.dynamicPaths = options.dynamicPaths ?? false
    const flatPaths = options.flatPaths
    const slots = options.slots
    prepareProgramEnvironment(this.environment)
    this.compiler = new Compiler(this.environment, this.dynamicPaths, flatPaths, slots)
    if (this.dynamicPaths) this.dynamicCompiler = this.compiler
    this.flatPaths = flatPaths ?? true
    this.slots = slots
    this.dynamicCache = sharedDynamicCache(this.flatPaths, slots)
  }

  execute(source: string): MolangValue {
    // The constructor prepared this stable environment once.
    try {
      if (!this.useCache) return this.executeUncached(source, this.environment)
      const program =
        this.latestProgram?.source === source ? this.latestProgram : this.compile(source)
      this.latestProgram = program
      return program.run(this.environment)
    } catch {
      return 0
    }
  }

  /** Execute a cached program against another stable environment object. */
  executeIn(source: string, environment: MolangEnvironment): MolangValue {
    try {
      if (environment === this.environment) return this.execute(source)
      this.prepareEnvironment(environment)
      // Static references bind the constructor's objects, even for an uncached parse.
      this.dynamicCompiler ??= new Compiler(this.environment, true, this.flatPaths, this.slots)
      return this.useCache
        ? this.compileWith(source, this.dynamicCompiler, this.dynamicCache).run(environment)
        : this.executeUncached(source, environment, this.dynamicCompiler)
    } catch {
      return 0
    }
  }

  /** Compile once and execute repeatedly against the supplied environment. */
  compile(source: string): MolangProgram {
    return this.compileWith(
      source,
      this.compiler,
      this.dynamicPaths ? this.dynamicCache : undefined
    )
  }

  private compileWith(
    source: string,
    compiler: Compiler,
    dynamicCache?: Map<string, MolangProgram>
  ): MolangProgram {
    const cached = dynamicCache ? dynamicCache.get(source) : this.programCache[source]
    if (cached) return cached

    const boundObjects = dynamicCache ? undefined : new Set<object>()
    const parsed = compiler.parse(source, boundObjects)
    const staticExpression = compiler.isStatic
    // Constants need one interpreter pass; arrays keep their evaluator so each
    // execution produces fresh values.
    const staticResult = staticExpression ? evaluate(parsed, this.environment) : undefined
    const executeCompiled =
      staticExpression && !Array.isArray(staticResult)
        ? () => normalizeResult(staticResult)
        : compileProgram(parsed, compiler.containsControlFlow)
    const run = (environment: MolangEnvironment, slots?: Float64Array): MolangValue => {
      try {
        return executeCompiled(environment, slots)
      } catch {
        return 0
      }
    }
    const program: MolangProgram = {
      source,
      isStatic: staticExpression,
      hasAssignments: compiler.containsAssignments,
      assignedVariables: compiler.assignedVariables,
      boundObjects: compiler.containsAssignments ? boundObjects : undefined,
      indexedAssignments: compiler.indexedAssignments,
      run,
      execute: (environment, slots) => {
        try {
          prepareProgramEnvironment(environment)
          return run(environment, slots)
        } catch {
          return 0
        }
      }
    }
    if (staticExpression) {
      const numeric = Number(normalizeResult(staticResult))
      if (Number.isFinite(numeric)) {
        ;(program as { staticValue?: number }).staticValue = numeric
      }
    }
    if (dynamicCache) {
      if (dynamicCache.size >= sharedProgramCacheLimit) {
        const oldest = dynamicCache.keys().next().value
        if (typeof oldest === 'string') dynamicCache.delete(oldest)
      }
      dynamicCache.set(source, program)
    } else {
      this.programCache[source] = program
    }
    return program
  }

  private prepareEnvironment(environment: MolangEnvironment) {
    prepareProgramEnvironment(environment)
  }

  /**
   * One interpreter pass over freshly linked instructions. Paths are rebound on
   * every call, so replaced host scopes are seen without `clearCache()`; only the
   * environment-independent Rust instructions are shared through the bounded
   * compiler cache.
   */
  private executeUncached(
    source: string,
    environment: MolangEnvironment,
    compiler = this.compiler
  ): MolangValue {
    const parsed = compiler.parse(source)
    return finishResult(evaluate(parsed, environment))
  }

  clearCache() {
    this.latestProgram = undefined
    for (const source of Object.keys(this.programCache)) delete this.programCache[source]
  }
}
