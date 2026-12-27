// `never[]` keeps the environment ergonomic for host functions with concrete
// parameter types while callers remain responsible for Molang coercion.
type MolangFunction = (...args: never[]) => MolangValue

type MolangObject = {
  [key: string]: MolangValue
}

export type MolangValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | MolangFunction
  | MolangValue[]
  | MolangObject

export type MolangEnvironment = MolangObject

export interface MolangOptions {
  /** Reuse compiled expressions for repeated preview evaluation. */
  useCache?: boolean
  /** Resolve property paths from the active execution environment. */
  dynamicPaths?: boolean
  /**
   * Whether dynamic paths may also resolve top-level dotted keys (e.g.
   * `environment['context.position.y']`). Defaults to `true` when
   * `dynamicPaths` is enabled.
   */
  flatPaths?: boolean
  /**
   * Optional compile-time mapping from canonical dotted paths (e.g.
   * `'variable.particle_age'`) to indices in the `Float64Array` passed to
   * `MolangProgram.run(environment, slots)` / `execute(environment, slots)`.
   */
  slots?: Readonly<Record<string, number>>
}
