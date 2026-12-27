// Runs the project's own modules: compiler plugins, components, commands,
// generator scripts and Molang scripts.

import type { Host } from './host'
import { dirname, extname, join } from './path'
import { parseJson } from './json5'

type Module = Record<string, any>
type Environment = Record<string, unknown>
/** A module Dash provides, or a function that makes it for one script. */
type Provided = Module | ((environment: Environment) => Module)

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

/** What a script without `export` assigned to `module.exports`, if anything. */
function fromCommonJs(exports: any): Module {
  const assigned = typeof exports === 'function' || Object.keys(exports ?? {}).length > 0
  if (!assigned) return {}
  // Compiled ES modules mark themselves and keep their default export apart.
  return { ...exports, __default__: exports.__esModule ? exports.default : exports }
}

export class Runtime {
  private evaluated = new Map<string, Module>()
  private provided = new Map<string, Provided>()

  constructor(
    private host: Host,
    private files: { readFile(path: string): Promise<File> },
    provided: Record<string, Provided> = {}
  ) {
    for (const name in provided) this.registerModule(name, provided[name]!)
  }

  registerModule(name: string, module: Provided) {
    this.provided.set(name, module)
  }
  deleteModule(name: string) {
    this.provided.delete(name)
  }
  clearCache() {
    this.evaluated.clear()
  }

  /** The exports of the module at `path`; its default export is `__default__`. */
  run(path: string, environment: Environment = {}, source?: string | File): Promise<Module> {
    return this.evaluate(path, environment, source, [])
  }

  private async evaluate(
    path: string,
    environment: Environment,
    source: string | File | undefined,
    importers: string[]
  ): Promise<Module> {
    const evaluated = this.evaluated.get(path)
    if (evaluated) return evaluated
    if (importers.includes(path)) {
      throw new Error(`modules import each other: ${[...importers, path].join(' -> ')}`)
    }
    const file = source ?? (await this.files.readFile(path))
    const text = typeof file === 'string' ? file : await file.text()
    const commonJs = { exports: {} as any }
    const scope: Environment = {
      ...environment,
      module: commonJs,
      exports: commonJs.exports,
      require: (name: string) => this.require(name, path, environment, [...importers, path])
    }
    try {
      // In a block, a module can declare names that are in its scope.
      const body = `{${this.host.call('module', path, text)}\n}//# sourceURL=${encodeURI(path)}`
      const run = new AsyncFunction(...Object.keys(scope), body)
      const exported = await run(...Object.values(scope))
      const module = Object.keys(exported).length > 0 ? exported : fromCommonJs(commonJs.exports)
      this.evaluated.set(path, module)
      return module
    } catch (error) {
      throw new Error(`Error in ${path}: ${error}`)
    }
  }

  private async require(
    name: string,
    from: string,
    environment: Environment,
    importers: string[]
  ): Promise<Module> {
    const provided = this.provided.get(name)
    if (provided) return typeof provided === 'function' ? provided(environment) : provided
    if (name.startsWith('https://')) {
      throw new Error(`cannot download ${name} during a build; add the module to the project`)
    }
    const path = name.startsWith('.') ? join(dirname(from), name) : name
    const extension = extname(path)
    const read = (candidate: string) => this.files.readFile(candidate).catch(() => undefined)
    if (extension === '.json') {
      const file = await read(path)
      if (file) {
        const json = parseJson(await file.text())
        return { ...json, __default__: json }
      }
    }
    const candidates = [`${path}.ts`, `${path}.js`]
    if (extension === '.ts' || extension === '.js') candidates.unshift(path)
    for (const candidate of candidates) {
      const file = await read(candidate)
      if (file) return this.evaluate(candidate, environment, file, importers)
    }
    throw new Error(`cannot find module "${name}"`)
  }
}
